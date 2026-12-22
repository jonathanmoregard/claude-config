// Star toggle: flips the star without reloading the list.
document.addEventListener("click", async (event) => {
  const button = event.target.closest("button.star");
  if (!button) return;
  const response = await fetch(`/api/contacts/${button.dataset.id}/star`, { method: "POST" });
  if (!response.ok) return;
  const { starred } = await response.json();
  button.setAttribute("aria-pressed", starred ? "true" : "false");
});
