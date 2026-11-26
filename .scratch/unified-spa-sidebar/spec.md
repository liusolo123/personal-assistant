# 统一 SPA 外壳与全局导航侧边栏

Status: ready-for-agent

## Problem Statement

当前 Web 界面的侧边栏仅存在于聊天页，目标与追踪页和长期记忆页则使用独立顶栏导航，并且三者为分立的多页应用（MPA）。用户在进入目标或长期记忆管理页后，无法像在聊天页那样展开侧边栏直接查看所有会话状态、快速切换至任意主会话/旁聊或新建旁聊，也无法通过同一套导航心智在聊天、目标与长期记忆之间无缝切换；同时，每次跨页跳转都会整页刷新并中断会话流式连接与页面状态。

## Solution

将聊天（`/`）、目标与追踪（`/goals`）和长期记忆（`/memory`）合并为单一 React 单页应用（SPA）外壳，抽离公共导航侧边栏与极简顶栏作为全站统一入口：

- 侧边栏在聊天、目标与追踪、长期记忆三个界面均可展开和收起，并成为各个界面与会话的统一切换入口。
- 侧边栏在所有屏幕尺寸下默认收起；桌面端展开时左侧停靠并推挤主区域，移动端展开时作为浮层抽屉覆盖主区域；点击切换至任意会话或管理页面后全端自动收起。
- 目标与追踪页、长期记忆页移除原有重复的顶栏导航页签、「外观」按钮与「返回会话」链接，统一为与聊天页一致的极简顶栏（左侧侧边栏开关 + 当前页标题）；外观切换与退出登录统一收口至侧边栏底部。
- 切换至目标或长期记忆页时，会话目录实时流持续在线，聊天视图在后台保活（仅视觉隐藏不卸载），保留流式回复、未发送草稿与滚动位置；目标与长期记忆页按需挂载以确保每次切入读取最新数据。
- 服务端对 `/`、`/goals`、`/memory` 统一返回同一份 SPA 入口 HTML，前端通过 History API 维护现有路径形态（含目标详情的 hash 路由），`/login` 保持服务端直出的无 JS 表单页。

## User Stories

1. As a user on the chat page, I want the sidebar to start collapsed on both desktop and mobile viewports, so that the conversation area occupies the full width by default.
2. As a user on the goals page, I want to open and close the navigation sidebar from the top-left menu button, so that I can switch to any thread or another management page without leaving the unified navigation flow.
3. As a user on the long-term memory page, I want to open and close the navigation sidebar from the top-left menu button, so that I can switch to any thread or the goals page using the same entry point as chat.
4. As a user on the goals or memory page, I want the sidebar to display the live thread list including the main thread, active side threads with busy indicators, and archived side threads, so that I can jump directly to any conversation or check whether a reply is still running.
5. As a user on the goals or memory page, I want the "New Side Thread" button to remain available in the sidebar, so that I can create a side thread from anywhere and land directly inside it.
6. As a user on the goals or memory page, I want current-thread-only actions (continue to side thread, rename, archive) to be hidden in the sidebar, so that the sidebar does not offer actions that do not apply to the current screen.
7. As a user on the goals or memory page, I want only the current management page item in the sidebar to be highlighted and no thread row highlighted, so that it is unambiguous which view is currently active.
8. As a user on the chat page, I want only the active thread row to be highlighted and neither management page highlighted, so that the current location is clear.
9. As a user on any screen, I want the sidebar to automatically collapse after I select a thread or switch to another page, so that the target content immediately gets the full screen width.
10. As a user on a desktop viewport, I want the expanded sidebar to dock on the left alongside the main content and be dismissible via the top-left toggle button or Escape key, so that I can inspect navigation without overlapping text.
11. As a user on a mobile viewport, I want the expanded sidebar to appear as a fixed overlay drawer with a close button and scrim backdrop, so that opening navigation never squeezes the main content width.
12. As a user on the goals or memory page, I want the top bar to show only the sidebar toggle button and the current page title without duplicate tabs, theme button, or back-to-chat link, so that navigation and global controls live in one consistent place.
13. As a user waiting for an assistant reply in chat, I want to switch to the goals or memory page and then return to the same thread without disconnecting the active reply stream, losing my unsent draft, or losing scroll position, so that checking reference information never disrupts an ongoing conversation.
14. As a user who just asked the assistant to record a workout or update long-term memory, I want switching to the goals or memory page to load fresh server data on entry, so that newly created records appear immediately without manual refresh.
15. As a user editing raw `MEMORY.md` with unsaved changes or a version conflict, I want clicking a sidebar link or thread to open a confirmation dialog before leaving the memory page, so that I do not accidentally lose unsaved edits during SPA navigation.
16. As a user editing raw `MEMORY.md` with unsaved changes, I want closing or refreshing the browser tab to still trigger the browser's leave warning, so that edits are protected against accidental reloads as well.
17. As a user switching pages via the sidebar, I want the browser URL (`/`, `/goals`, `/memory`, and goal detail hashes `#/goals/:id`, `#/trackers/:id`) and page title to update via the History API, so that browser back/forward buttons, bookmarks, and direct URL refreshes continue to work seamlessly.
18. As a user navigating to `/goals` or `/memory` directly or via login redirection (`?next=/goals`), I want the server to serve the SPA shell and land directly on the requested view, so that deep links and authentication flows remain intact.
19. As a user signed in through the shared web login portal, I want the theme switcher and logout form in the sidebar to work identically from chat, goals, and memory views, and session revocation in another tab to continue redirecting to `/login`.
20. As a future developer adding the administrator console (ADR 0024), I want the navigation shell and sidebar to be cleanly decoupled from chat-specific state, so that additional top-level views can be plugged into the same shell without duplicating layout or navigation logic.

## Implementation Decisions

- **Unified SPA Architecture (ADR 0025)**: Consolidate the three separate Vite HTML entry points (chat, goals, memory) into a single SPA entry bundle while keeping `/login` as a server-rendered, JavaScript-free HTML page. Update the static asset server so `/`, `/goals`, and `/memory` all serve the single SPA entry HTML with the existing session-binding injection and strict CSP headers.
- **Route Model & History API Synchronization**: Represent top-level views as a discriminated union (`chat` for `/`, `goals` for `/goals`, `memory` for `/memory`). Synchronize navigation using `history.pushState` and listen to `popstate` so browser back/forward works across views and preserves goal/tracker hash sub-routes (`#/goals/:id`, `#/trackers/:id`). Update `document.title` when switching views or active threads.
- **Shared App Shell & Sidebar Decoupling**: Introduce a top-level SPA shell component that owns:
  - Current top-level view and navigation guard hook (used by the long-term memory editor to intercept dirty/conflicted navigation with a confirmation dialog before proceeding or cancelling).
  - Global sidebar open/closed state (initialized to `false` on all viewports) and responsive docked-vs-drawer mode (`min-width: 760px`), including `Escape` key dismissal, focus restoration to the active view's menu toggle button, and mobile scrim dismissal.
  - Persistent thread directory SSE connection (`/api/threads/events`), active thread selection state, logout visibility state, and the "New Side Thread" modal flow so creating a side thread works from any view and navigates straight into chat with the newly created thread selected.
- **View Lifecycle & Chat Keep-Alive**:
  - Keep the chat workspace mounted at all times inside the shell and hide it via the `hidden` attribute when viewing goals or memory, preserving active thread SSE streams, unsent text/attachment drafts, and scroll position.
  - Mount the goals view and long-term memory view conditionally only when active so each visit fetches fresh server snapshots and cleanly disposes local state on exit.
- **Unified Minimal Topbar**: Remove the legacy multi-tab topbar component from goals and memory views. Render a consistent minimal topbar across goals and memory views matching the chat topbar geometry: left-aligned sidebar toggle button (`aria-expanded`, `aria-controls`) and current page title. Keep the goal/tracker detail view's internal back-to-list navigation unchanged.
- **Sidebar Contextual Visibility & Highlighting**:
  - On chat view: show the current-thread action bar (`continue`, `rename`, `archive`) and highlight the active thread row with `aria-current="true"`; do not highlight management page links.
  - On goals or memory view: hide the current-thread action bar, remove `aria-current` from all thread rows, and highlight the active management link with `aria-current="page"`.
  - Clicking any thread row or management link collapses the sidebar on all viewports and navigates to the target view/thread (subject to the navigation guard when leaving dirty memory raw edit).
- **Web Session Compatibility**: Keep `#web-logout` mounted in the persistent sidebar so the existing session-check script can toggle its visibility on HTTP 204 and trigger cross-tab logout announcements regardless of which view is active.
- **Legacy Entry Cleanup**: Remove the redundant Vite multi-entry HTML files for goals and memory from the Vite build configuration so only the single SPA entry is built and emitted.

## Testing Decisions

- **Testing Seam**: Use the existing highest-level HTTP/SSE + real Chromium end-to-end test seam already established in the test suite (starting the real gateway server on a temporary data directory and driving the built web bundle in Chromium). Do not add unit tests coupled to internal React component state or CSS class names.
- **External Behaviors to Verify**:
  - Default collapsed sidebar state on both desktop and mobile viewports across `/`, `/goals`, and `/memory`.
  - Opening the sidebar on `/goals` and `/memory`, verifying live thread list rendering, active management link highlighting, non-highlighted thread rows, hidden current-thread actions, and absence of legacy topbar tabs/back-link.
  - Switching between `/`, `/goals`, `/memory`, and specific side threads via the sidebar, verifying URL updates, auto-collapse of the sidebar after navigation, and browser back/forward history.
  - Creating a new side thread from `/goals` or `/memory` via the sidebar and landing in chat on the new thread.
  - Chat keep-alive: starting an assistant reply and typing a draft in chat, switching to `/goals` or `/memory`, returning to chat, and verifying the draft and live/completed reply survived without losing state.
  - Unsaved memory raw-edit guard: editing raw `MEMORY.md`, attempting to switch via the sidebar, cancelling to stay on memory with draft intact, then confirming to discard and navigate.
  - Deep linking directly to `/goals` and `/memory` on a fresh page load and verifying shared-web authentication logout from the sidebar.
- **Prior Art**: Follow the existing browser test patterns in the main-thread, goal, memory, and web-auth test suites, updating any assertions that previously assumed the sidebar started expanded on desktop or referenced removed topbar elements.

## Out of Scope

- Implementing the administrator console page or admin APIs (ADR 0024); this change only establishes the reusable shell structure.
- Changing goal detail hash routes (`#/goals/:id`, `#/trackers/:id`) to path-based routes.
- Redesigning the visual layout of chat messages, goal lists/details, or memory cards beyond unifying the topbar and sidebar shell.
- Deleting legacy M0 prototype files under the repository root.

## Further Notes

- ADR reference: `docs/adr/0025-unified-spa-shell-and-navigation-sidebar.md`.
- Must maintain compatibility with older mobile browser engines (no CSS `:has()` selectors, no CSS Media Queries Level 4 range syntax, explicit `data-drawer="true"` styling for drawer layout).
