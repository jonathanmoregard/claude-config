# Usage policy for automated clients

The forum is run by volunteers on a small budget. Scripts, crawlers and bots
are welcome on these terms:

1. At most 6 requests per minute per client: one request every 10 seconds,
   no bursts. Responses carry `X-RateLimit-Limit` and `X-RateLimit-Window`.
2. Identify your client: a `User-Agent` naming the tool and a contact.
3. A client over the limit gets `429` with `Retry-After`. Clients that keep
   going are challenged and then blocked at the edge for at least 24 hours.
4. Do not crawl `/api/search`.
