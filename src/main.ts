import "@/styles/main.css";
import { mountScaffoldApp } from "@/ui";

function bootstrap(): void {
  const root = document.getElementById("app");
  if (!root) {
    throw new Error("Root container #app not found");
  }
  mountScaffoldApp(root);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", bootstrap, { once: true });
} else {
  bootstrap();
}
