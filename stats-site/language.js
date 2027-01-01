"use strict";

const LANGUAGE_STORAGE_KEY = "puksun-bussit-language";
const LANGUAGES = ["fi", "en"];

const readLanguagePreference = () => {
  const requested = new URLSearchParams(location.search).get("lang");
  if (LANGUAGES.includes(requested)) return requested;
  try {
    const saved = localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (LANGUAGES.includes(saved)) return saved;
  } catch {
    // The URL still selects the language when browser storage is disabled.
  }
  return "fi";
};

const language = readLanguagePreference();
const translate = (finnish, english) => language === "en" ? english : finnish;
const locale = translate("fi-FI", "en-GB");
document.documentElement.lang = language;

document.addEventListener("DOMContentLoaded", () => {
  const languageSwitch = document.getElementById("language-options");
  languageSwitch.querySelector('input[value="' + language + '"]').checked = true;
  if (language === "en") {
    document.title = "Puksun bussit · Statistics";
    document.querySelectorAll("[data-en]").forEach((element) => {
      element.textContent = element.dataset.en;
    });
    document.querySelectorAll("[data-en-aria-label]").forEach((element) => {
      element.setAttribute("aria-label", element.dataset.enAriaLabel);
    });
  }
  // An explicit language link also works without storage.
  document.querySelector("header h1 a").href = translate("/", "/?lang=en");
  try {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  } catch {
    // The selected language is still available in the URL.
  }
  languageSwitch.addEventListener("change", (event) => {
    const url = new URL(location.href);
    url.searchParams.set("lang", event.target.value);
    location.href = url.href;
  });
});
