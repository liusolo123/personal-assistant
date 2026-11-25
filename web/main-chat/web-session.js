// Detects revoked browser sessions even when an older page is still open.
const webSession = document.querySelector('meta[name="assistant-session"]')?.content;
const sessionNoticeKey = "assistant-session-changed";
let checkingWebSession = false;
let webSessionEnded = false;

function webSessionPath(path) {
	return webSession ? `/_session/${webSession}${path}` : path;
}

function hideWebSession() {
	document.body.style.setProperty("display", "none", "important");
}

function checkWebSession() {
	if (checkingWebSession || webSessionEnded) return;
	checkingWebSession = true;
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 5000);
	void fetch(webSessionPath("/auth/session"), { cache: "no-store", signal: controller.signal })
		.then((response) => {
			if (response.status === 401) {
				webSessionEnded = true;
				if (webSession) {
					document.body.replaceChildren();
					try {
						for (const key of Object.keys(sessionStorage)) {
							if (
								key.startsWith(`main-chat-pending:${webSession}:`) ||
								key === `assistant-active-thread:${webSession}`
							) {
								sessionStorage.removeItem(key);
							}
						}
					} catch {
						// A locked-down browser may not have storage.
					}
				}
				const next = location.pathname === "/" ? "" : `?next=${encodeURIComponent(location.pathname)}`;
				location.replace(`/login${next}`);
			} else if (response.status === 204) {
				if (webSession) document.body.style.removeProperty("display");
				const logout = document.getElementById("web-logout");
				if (logout) logout.hidden = false;
			}
		})
		.catch(() => {})
		.finally(() => {
			clearTimeout(timeout);
			checkingWebSession = false;
		});
}

window.addEventListener("pageshow", checkWebSession);
document.addEventListener("visibilitychange", () => {
	if (!document.hidden) checkWebSession();
});

if (webSession) {
	window.addEventListener("pagehide", hideWebSession);
	window.addEventListener("storage", (event) => {
		if (event.key === sessionNoticeKey && event.newValue !== webSession) {
			hideWebSession();
			checkWebSession();
		}
	});
	const announce = (value) => {
		try {
			localStorage.setItem(sessionNoticeKey, value);
		} catch {
			// Polling and server-side request checks still work without storage.
		}
	};
	announce(webSession);
	document.querySelector("#web-logout form")?.addEventListener("submit", () => announce(`logout:${webSession}`));
	setInterval(checkWebSession, 2000);
}
