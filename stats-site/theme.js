"use strict";

const THEME_STORAGE_KEY = "puksun-bussit-theme";
const THEME_PREFERENCES = ["system", "light", "dark"];
const systemDarkMode = window.matchMedia("(prefers-color-scheme: dark)");

const readThemePreference = () => {
  try {
    const savedTheme = localStorage.getItem(THEME_STORAGE_KEY);
    if (THEME_PREFERENCES.includes(savedTheme)) return savedTheme;
  } catch {
    // The theme still works if browser storage is disabled.
  }
  return "system";
};

let themePreference = readThemePreference();

const applyTheme = () => {
  document.documentElement.dataset.theme =
    themePreference === "system" ? (systemDarkMode.matches ? "dark" : "light") : themePreference;
};

// This script runs before the stylesheet, so a saved theme is applied before paint.
applyTheme();
systemDarkMode.addEventListener("change", applyTheme);

document.addEventListener("DOMContentLoaded", () => {
  const themeSwitch = document.getElementById("theme-options");
  themeSwitch.querySelector('input[value="' + themePreference + '"]').checked = true;
  themeSwitch.addEventListener("change", (event) => {
    themePreference = event.target.value;
    applyTheme();
    try {
      localStorage.setItem(THEME_STORAGE_KEY, themePreference);
    } catch {
      // Keep the selected theme for this page even if it cannot be saved.
    }
  });
});
