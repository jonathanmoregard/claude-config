// Condense side panels on narrower screens so the list keeps its width.
function condensePanels() {
  const narrow = window.innerWidth < 1400;
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('is-condensed', narrow));
}

window.addEventListener('resize', condensePanels);
condensePanels();
