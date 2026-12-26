// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { generatePassphrase, ownPasswordProblem } from "./generate.js";

const SAVE_LABEL = "Save password and continue";

/**
 * The behavior of the native "Choose a password" window (`public/owner-password.html`).
 * Fields are masked by default. "Suggest a password" fills both the new password and
 * confirm fields and reveals them. Show/Hide toggles masking with aria-pressed.
 * `search` is the window's query string.
 */
export function mountOwnerPasswordDialog(document, { invoke, clipboard, generate = generatePassphrase, search = "" }) {
  const form = document.getElementById("password-form");
  const passwordInput = document.getElementById("password-input");
  const confirmInput = document.getElementById("confirm-input");
  const toggleButton = document.getElementById("toggle-button");
  const copyButton = document.getElementById("copy-button");
  const suggestButton = document.getElementById("suggest-button");
  const button = document.getElementById("submit-button");
  const errorBox = document.getElementById("error");

  // The sentence that choosing a password signs other browsers and command-line tokens out is true only when one
  // is signed in. The desktop opens the window with `?others=0` when nothing else is; any other address keeps it.
  const effect = document.getElementById("password-effect");
  if (effect && new URLSearchParams(search).get("others") === "0") effect.hidden = true;

  function showError(message) {
    errorBox.textContent = message;
    errorBox.classList.add("visible");
  }

  function clearError() {
    errorBox.textContent = "";
    errorBox.classList.remove("visible");
  }

  function reveal(shown) {
    passwordInput.type = shown ? "text" : "password";
    confirmInput.type = shown ? "text" : "password";
    toggleButton.textContent = shown ? "Hide" : "Show";
    toggleButton.setAttribute("aria-pressed", String(shown));
  }

  toggleButton.addEventListener("click", () => reveal(passwordInput.type === "password"));

  copyButton.addEventListener("click", async () => {
    try {
      await clipboard.writeText(passwordInput.value);
      copyButton.textContent = "Copied";
    } catch {
      passwordInput.select();
      showError("Copy did not work. Select the password and copy it yourself.");
    }
  });

  suggestButton.addEventListener("click", () => {
    clearError();
    const suggestion = generate();
    passwordInput.value = suggestion;
    confirmInput.value = suggestion;
    reveal(true);
  });

  passwordInput.focus();

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitPassword();
  });

  async function submitPassword() {
    const password = passwordInput.value;
    const confirmation = confirmInput.value;
    clearError();
    const problem = ownPasswordProblem(password);
    if (problem) {
      showError(problem);
      return;
    }
    if (password !== confirmation) {
      showError("The passwords do not match.");
      return;
    }
    if (typeof invoke !== "function") {
      showError("This window cannot reach DataConnect. Restart the app and try again.");
      return;
    }
    button.disabled = true;
    button.textContent = "Saving...";
    try {
      await invoke("set_desktop_owner_password", { password });
    } catch (error) {
      showError(typeof error === "string" ? error : "Could not set the owner password.");
      button.disabled = false;
      button.textContent = SAVE_LABEL;
    }
  }
}
