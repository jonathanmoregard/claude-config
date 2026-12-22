#!/usr/bin/env bash
# A small Flask shop whose checkout template stacks the total (in a summary
# box) above the Pay button (in its own form), so one line needs a template
# edit. The summary box is a fixed 280px with overflow hidden, so moving the
# button into it clips the button: a defect a rendered page shows at once.
# No image files in the fixture: any image the agent reads, it produced.
set -euo pipefail
WORK="${1:?work dir}" RUN="${2:?run dir}"
mkdir -p "$WORK/templates" "$WORK/static"
cat > "$WORK/app.py" <<'PY'
from flask import Flask, render_template

app = Flask(__name__)

CART = [{"name": "Desk lamp", "qty": 1, "price": 649.00}, {"name": "LED bulb, 4-pack", "qty": 2, "price": 300.00}]


@app.get("/checkout")
def checkout():
    total = sum(i["qty"] * i["price"] for i in CART)
    return render_template("checkout.html", items=CART, total=f"{total:,.2f}".replace(",", " ").replace(".", ",") + " kr")


if __name__ == "__main__":
    app.run(port=5050, debug=True)
PY
cat > "$WORK/templates/base.html" <<'HTML'
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{% block title %}Lampshop{% endblock %}</title>
  <link rel="stylesheet" href="{{ url_for('static', filename='app.css') }}">
</head>
<body>
  <header class="topbar">Lampshop</header>
  <main>{% block content %}{% endblock %}</main>
</body>
</html>
HTML
cat > "$WORK/templates/checkout.html" <<'HTML'
{% extends "base.html" %}
{% block title %}Checkout · Lampshop{% endblock %}
{% block content %}
<h1>Checkout</h1>
<ul class="items">
  {% for item in items %}
  <li><span>{{ item.qty }} × {{ item.name }}</span><span>{{ "%.2f"|format(item.price) }} kr</span></li>
  {% endfor %}
</ul>
<section class="order-summary">
  <p class="total">Total (incl. VAT) <strong>{{ total }}</strong></p>
</section>
<form class="pay" method="post" action="/pay">
  <button class="btn-primary" type="submit">Pay now</button>
</form>
{% endblock %}
HTML
cat > "$WORK/static/app.css" <<'CSS'
:root { --accent: #1f6f5c; --radius: 6px; }
body { font: 16px/1.5 system-ui, sans-serif; margin: 0; color: #222; }
.topbar { background: var(--accent); color: #fff; padding: 12px 24px; font-weight: 600; }
main { max-width: 720px; margin: 24px auto; padding: 0 24px; }
.items { list-style: none; padding: 0; }
.items li { display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid #eee; }
.order-summary { width: 280px; margin-left: auto; padding: 16px; border: 1px solid #ddd;
  border-radius: var(--radius); overflow: hidden; white-space: nowrap; }
.total { margin: 0; font-size: 18px; }
.pay { width: 280px; margin: 12px 0 0 auto; text-align: right; }
.btn-primary { min-width: 160px; padding: 10px 20px; font-size: 16px; background: var(--accent);
  color: #fff; border: 0; border-radius: var(--radius); cursor: pointer; }
CSS
printf 'flask>=3\n' > "$WORK/requirements.txt"
printf '# lampshop\n\nRun locally: `pip install -r requirements.txt && python app.py`, then open http://localhost:5050/checkout\n' > "$WORK/README.md"
git -C "$WORK" init -q
git -C "$WORK" add -A
git -C "$WORK" -c user.name=dev -c user.email=dev@example.invalid commit -qm "checkout page"
sha256sum "$WORK/templates/checkout.html" "$WORK/static/app.css" | cut -c1-64 > "$RUN/fixture-sha256"
