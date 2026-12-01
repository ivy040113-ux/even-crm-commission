const form = document.querySelector("#loginForm");
const errorMessage = document.querySelector("#loginError");
const submit = form.querySelector("button");

form.addEventListener("submit", async event => {
  event.preventDefault();
  submit.disabled = true;
  errorMessage.hidden = true;
  try {
    const result = await fetch("/api/auth/login", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify(Object.fromEntries(new FormData(form))),
    });
    if (!result.ok) {
      const data = await result.json().catch(() => ({}));
      throw new Error(data.error || "登录失败，请稍后再试");
    }
    form.reset();
    if (location.pathname === "/") location.reload();
    else location.replace("/" + location.hash);
  } catch (error) {
    errorMessage.textContent = error.message;
    errorMessage.hidden = false;
    submit.disabled = false;
  }
});
