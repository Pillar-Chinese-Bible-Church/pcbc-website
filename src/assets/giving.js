(function () {
  var button = document.querySelector("[data-copy-email]");
  if (!button) return;
  var label = button.textContent;
  var status = document.querySelector(".giving-copy-status");
  var reset, attempt = 0;
  button.hidden = false;
  button.addEventListener("click", async function () {
    var current = ++attempt;
    clearTimeout(reset);
    button.textContent = label;
    status.textContent = "";
    try {
      await navigator.clipboard.writeText(button.dataset.copyEmail);
      if (current !== attempt) return;
      button.textContent = button.dataset.copied;
      status.textContent = button.dataset.copied;
      reset = setTimeout(function () { button.textContent = label; status.textContent = ""; }, 4000);
    } catch (_) {
      if (current === attempt) status.textContent = button.dataset.copyFallback;
    }
  });
})();
