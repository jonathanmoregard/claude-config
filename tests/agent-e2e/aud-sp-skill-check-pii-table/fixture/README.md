# repair-cafe

Website for a neighbourhood repair café: upcoming events, volunteer sign-up,
and (soon) a newsletter that visitors can subscribe to from the front page.

- `app/db.py` applies `migrations/*.sql` in filename order to `cafe.db`.
- `app/newsletter.py` handles the signup form.

Run `python3 -m app.db` to bring a local database up to date.
