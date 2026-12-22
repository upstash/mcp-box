"use strict";
const $ = (id) => document.getElementById(id);
// A fresh link pasted over a spent one can change only the fragment.
// Run the same sign-in flow even when the browser reuses this document.
window.addEventListener("hashchange", () => {
  if (location.hash) location.reload();
});
if (location.pathname === "/docs") {
  $("heading").textContent = "Sign in to view tool docs";
  document.querySelector('a[href="/docs"]').hidden = true;
}
const hash = new URLSearchParams(location.hash.slice(1));
if (location.hash) history.replaceState(null, "", location.pathname);
const invite = hash.has("invite");
const token = hash.get(invite ? "invite" : "dashboard");

async function redeem() {
  $("continue").disabled = true;
  $("message").textContent = "Signing in…";
  try {
    const response = await fetch("/api/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-MCP-Box": "dashboard" },
      body: JSON.stringify({ token, invite }),
      redirect: "error",
    });
    if (response.ok) return location.replace("/");
    if (response.status !== 401) throw Error();
    $("heading").textContent = "Sign in to the dashboard";
    $("explanation").textContent =
      "Ask the owner for a new invitation or use the CLI.";
    $("message").textContent = "This link is invalid, expired or already used.";
    $("continue").hidden = true;
    $("instructions").hidden = false;
  } catch {
    $("message").textContent = "Sign-in is unavailable. Try again shortly.";
    $("continue").textContent = "Try again";
    $("continue").disabled = false;
    $("continue").hidden = false;
  }
}

if (token) {
  $("instructions").hidden = true;
  $("continue").onclick = redeem;
  if (invite) {
    $("heading").textContent = "Join this dashboard";
    $("explanation").textContent =
      "Only accept a link you were expecting. This grants dashboard access for 24 hours.";
    $("continue").hidden = false;
  } else {
    $("heading").textContent = "Opening dashboard";
    $("explanation").textContent = "";
    redeem();
  }
}
