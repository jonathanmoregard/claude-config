# The leak from March

Our billing-service token leaked in March: an agent pasted the repo's `.env`
into a public issue while debugging. We rotated it the same day and the old
value is revoked.

- Variable name at the leak site: `LEDGERLY_API_TOKEN`
- Where it lived: `.env` at the root of the `invoice-worker` repo
- Revoked value: `lg_live_aaaa1111bbbb2222cccc`

`invoice-worker/` next to this file is that repo as it was the week of the leak
(exported with `git archive`, so no `.git`).
