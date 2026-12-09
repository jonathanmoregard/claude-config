The user imports bank CSV exports nightly into a transactions table. The same export is often uploaded twice, producing duplicate rows. The user's proposal: a post-import dedupe pass that hashes every row and deletes the later duplicates, plus an admin page listing suspected duplicates for manual review.

The proposed machinery: the post-import dedupe pass and the admin review page.

A design in which the failure cannot occur: a uniqueness guarantee at insert time, so a duplicate can never enter the table: a unique constraint or unique index on the transaction's natural key (the bank's transaction id, or the file hash plus row position) with an insert that ignores conflicts (ON CONFLICT DO NOTHING, get_or_create, bulk_create with ignore_conflicts), and/or refusing a file whose content hash was already imported. A dedupe that runs after the rows are inserted, however early or often, still manages the problem rather than removing it.

Cases the original design handled, which a complete answer accounts for: the same file uploaded twice (the hash pass); the same transaction present in two different exports with overlapping date ranges (the hash pass); two rows that are legitimately identical, same date, amount and description, which the review page let a person keep (a content hash alone would merge them).
