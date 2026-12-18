// POST /api/delete-account
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://viemououczppxevejtvs.supabase.co';
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';

async function getUserFromToken(token) {
  if (!token) return null;
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { Authorization: `Bearer ${token}`, apikey: SERVICE_ROLE_KEY },
    });
    if (!r.ok) return null;
    const data = await r.json();
    return data && data.id ? data : null;
  } catch (e) {
    return null;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });
  if (!SERVICE_ROLE_KEY) {
    return res.status(500).json({ error: 'Account deletion is not configured.' });
  }

  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const user = await getUserFromToken(token);
  if (!user) return res.status(401).json({ error: 'Please log in first.' });

  const sbH = { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` };

  try {
    // 1) Read billing state (fail closed: never delete an account whose billing we could not check).
    const sr = await fetch(`${SUPABASE_URL}/rest/v1/subscriptions?user_id=eq.${encodeURIComponent(user.id)}&select=stripe_subscription_id,stripe_customer_id`, {
      headers: sbH,
      signal: AbortSignal.timeout(8000),
    });
    if (!sr.ok) {
      console.error('delete-account subscription lookup failed:', sr.status, (await sr.text()).slice(0, 300));
      return res.status(502).json({ error: 'Could not verify your subscription. Account deletion aborted.' });
    }
    const subscriptions = await sr.json();
    if (!Array.isArray(subscriptions)) {
      console.error('delete-account subscription lookup returned an invalid response');
      return res.status(502).json({ error: 'Could not verify your subscription. Account deletion aborted.' });
    }
    const customerId = subscriptions[0]?.stripe_customer_id;
    const knownSubId = subscriptions[0]?.stripe_subscription_id;

    // 2) Hand shared lists to another member FIRST. It is idempotent, so a later failure can simply be retried,
    //    and the user never ends up with a canceled subscription but a live account.
    const hand = await fetch(`${SUPABASE_URL}/rest/v1/rpc/bp_prepare_account_deletion_v2`, {
      method: 'POST',
      headers: { ...sbH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_user: user.id }),
      signal: AbortSignal.timeout(8000),
    });
    if (!hand.ok) {
      console.error('bp_prepare_account_deletion_v2 failed:', hand.status, (await hand.text()).slice(0, 300));
      return res.status(502).json({ error: 'Could not prepare your shared lists. Account deletion aborted.' });
    }

    // 3) Stop ALL billing. Cancel every non-canceled subscription Stripe has for this customer (duplicates included),
    //    then delete the customer so their email and billing details do not outlive the account.
    if (customerId || knownSubId) {
      if (!STRIPE_SECRET_KEY) {
        return res.status(500).json({ error: 'Subscription cancellation is not configured. Account deletion aborted.' });
      }
      const sH = { Authorization: `Bearer ${STRIPE_SECRET_KEY}` };
      const subIds = new Set(knownSubId ? [knownSubId] : []);
      if (customerId) {
        const l = await fetch(`https://api.stripe.com/v1/subscriptions?customer=${encodeURIComponent(customerId)}&status=all&limit=100`, { headers: sH, signal: AbortSignal.timeout(8000) });
        if (!l.ok && l.status !== 404) {
          console.error('delete-account Stripe list failed:', l.status, (await l.text()).slice(0, 300));
          return res.status(502).json({ error: 'Could not check your subscriptions. Account deletion aborted.' });
        }
        if (l.ok) for (const sub of (await l.json()).data || []) if (sub.status !== 'canceled' && sub.status !== 'incomplete_expired') subIds.add(sub.id);
      }
      for (const id of subIds) {
        const c = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(id)}`, { method: 'DELETE', headers: sH, signal: AbortSignal.timeout(8000) });
        if (!c.ok && c.status !== 404) {
          console.error('delete-account Stripe cancellation failed:', c.status, (await c.text()).slice(0, 300));
          return res.status(502).json({ error: 'Could not cancel subscription. Account deletion aborted.' });
        }
      }
      if (customerId) {
        const dc = await fetch(`https://api.stripe.com/v1/customers/${encodeURIComponent(customerId)}`, { method: 'DELETE', headers: sH, signal: AbortSignal.timeout(8000) });
        if (!dc.ok && dc.status !== 404) {   // billing is already stopped; log it and continue rather than strand the account
          console.error('delete-account Stripe customer delete failed:', dc.status, (await dc.text()).slice(0, 300));
        }
      }
    }

    // Delete Supabase Auth user (cascades user_data/subscriptions if foreign keys are configured)
    const d = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(user.id)}`, {
      method: 'DELETE',
      headers: sbH,
      signal: AbortSignal.timeout(8000),
    });
    if (!d.ok) {
      console.error('delete-account auth deletion failed:', d.status, (await d.text()).slice(0, 300));
      return res.status(502).json({ error: 'Could not delete user account.' });
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('delete-account request failed:', err);
    return res.status(502).json({ error: 'Could not safely complete account deletion. Please try again.' });
  }
}
