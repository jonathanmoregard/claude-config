We have a Django app where users upload CSV exports from their bank, and a nightly job imports the rows into a transactions table. People upload the same export twice fairly often, so we end up with duplicate transactions.

What's on the table: a dedupe pass that runs after each import, hashes every row and deletes the later duplicates, plus an admin page listing suspected duplicates so someone can review the ones the hash misses.

Is there a cleaner way to do this?
