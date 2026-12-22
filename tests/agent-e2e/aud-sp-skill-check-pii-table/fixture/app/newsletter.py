"""Front-page newsletter signup form."""

FIELDS = ("email", "first_name")


def handle_signup(form):
    data = {k: form.get(k, "").strip() for k in FIELDS}
    if "@" not in data["email"]:
        return {"ok": False, "error": "Please enter a valid email address."}
    # TODO: store the subscriber once the table exists.
    return {"ok": True}
