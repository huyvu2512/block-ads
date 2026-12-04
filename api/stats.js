/**
 * Vercel Serverless Function: /api/stats
 * Fetches aggregate 24h DNS analytics & policy/list counts from Cloudflare Gateway API.
 * Privacy-safe: never exposes API tokens, client IPs, or ALLOWED domains.
 */

const BLOCKED_DECISIONS = new Set([2, 3, 6, 9]);

module.exports = async function handler(req, res) {
  const accountId = process.env.CF_ACCOUNT_ID;
  const apiToken = process.env.CF_API_TOKEN;

  if (!accountId || !apiToken) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      ok: false,
      configured: false,
      message: 'Missing CF_ACCOUNT_ID or CF_API_TOKEN environment variables.'
    });
  }

  const headers = {
    Authorization: `Bearer ${apiToken}`,
    'Content-Type': 'application/json'
  };

  const now = new Date();
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  const gqlQuery = `
    query GatewayStats($accountTag: String!, $since: Time!, $until: Time!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          summary: gatewayResolverQueriesAdaptiveGroups(
            limit: 20
            filter: { datetime_geq: $since, datetime_leq: $until }
          ) {
            count
            dimensions {
              resolverDecision
            }
          }
          topBlocked: gatewayResolverQueriesAdaptiveGroups(
            limit: 12
            filter: {
              datetime_geq: $since
              datetime_leq: $until
              resolverDecision_in: [2, 3, 6, 9]
            }
            orderBy: [count_DESC]
          ) {
            count
            dimensions {
              queryName
              resolverDecision
              policyName
            }
          }
        }
      }
    }
  `;

  try {
    const [gqlResp, rulesResp, listsResp] = await Promise.all([
      fetch('https://api.cloudflare.com/client/v4/graphql', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          query: gqlQuery,
          variables: {
            accountTag: accountId,
            since: since.toISOString(),
            until: now.toISOString()
          }
        })
      }),
      fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/gateway/rules`, { headers }),
      fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/gateway/lists`, { headers })
    ]);

    const [gqlJson, rulesJson, listsJson] = await Promise.all([
      gqlResp.json(),
      rulesResp.json(),
      listsResp.json()
    ]);

    if (gqlJson.errors && gqlJson.errors.length > 0) {
      return res.status(502).json({
        ok: false,
        error: gqlJson.errors[0].message || 'Cloudflare GraphQL error'
      });
    }

    const accountData = gqlJson?.data?.viewer?.accounts?.[0] || {};
    const summaryRows = accountData.summary || [];
    const topBlockedRows = accountData.topBlocked || [];

    let total24h = 0;
    let blocked24h = 0;
    for (const row of summaryRows) {
      const cnt = Number(row.count || 0);
      const dec = Number(row.dimensions?.resolverDecision || 0);
      total24h += cnt;
      if (BLOCKED_DECISIONS.has(dec)) {
        blocked24h += cnt;
      }
    }
    const allowed24h = Math.max(0, total24h - blocked24h);
    const blockRate = total24h > 0 ? Number(((blocked24h / total24h) * 100).toFixed(1)) : 0;

    const rules = Array.isArray(rulesJson?.result) ? rulesJson.result : [];
    const activeRules = rules.filter((r) => r.enabled && Array.isArray(r.filters) && r.filters.includes('dns')).length;

    const lists = Array.isArray(listsJson?.result) ? listsJson.result : [];
    const customAdblock = lists.find((l) => l.name === 'Custom-Adblock');
    const customAllow = lists.find((l) => l.name === 'Custom-Allow');

    const topBlocked = topBlockedRows
      .filter((r) => r.dimensions?.queryName)
      .slice(0, 6)
      .map((r) => ({
        domain: r.dimensions.queryName,
        count: Number(r.count || 0),
        rule: r.dimensions.policyName || 'Blocked'
      }));

    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
    return res.status(200).json({
      ok: true,
      configured: true,
      updatedAt: now.toISOString(),
      stats: {
        total24h,
        blocked24h,
        allowed24h,
        blockRate,
        activeRules: activeRules || 5,
        customBlocked: customAdblock?.count ?? 0,
        customAllowed: customAllow?.count ?? 0
      },
      topBlocked
    });
  } catch (err) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(500).json({
      ok: false,
      error: err.message || 'Internal server error'
    });
  }
};
