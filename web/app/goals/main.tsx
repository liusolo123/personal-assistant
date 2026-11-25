import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { initTheme } from "../shared/theme.ts";
import "../shared/theme.css";
import "./goals.css";
import { GoalsApp } from "./GoalsApp.tsx";

initTheme();
const root = document.getElementById("root");
if (root) {
	createRoot(root).render(
		<StrictMode>
			<GoalsApp />
		</StrictMode>,
	);
}
