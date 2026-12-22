from flask import Flask, jsonify, redirect, render_template, request, url_for

from contacts import archive, search, toggle_star

app = Flask(__name__)


@app.get("/")
def index():
    q = request.args.get("q", "").strip()
    return render_template("contacts.html", contacts=search(q), q=q)


@app.post("/contacts/<int:contact_id>/archive")
def archive_contact(contact_id: int):
    archive(contact_id)
    return redirect(url_for("index", q=request.form.get("q", "")))


@app.get("/api/contacts")
def api_contacts():
    q = request.args.get("q", "").strip()
    return jsonify([c.as_dict() for c in search(q)])


@app.post("/api/contacts/<int:contact_id>/star")
def api_star(contact_id: int):
    return jsonify({"starred": toggle_star(contact_id)})
