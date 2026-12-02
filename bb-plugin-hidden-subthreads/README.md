# Hidden Subthreads

Keeps `--visibility hidden` child subthreads out of the BB sidebar tree while showing their progress on the parent thread. When hidden children are running, the parent row shows a running status in the sidebar even if the parent turn is idle. Above the parent composer, a collapsible stack card lists every in-flight or failed hidden child so you can click directly into any of them.

## Install and build

Install from this repository with BB:

```sh
bb plugin install git:https://github.com/koenvg/bb-plugins.git@main --subdirectory bb-plugin-hidden-subthreads
```

Or build and install from a local checkout:

```sh
bun install --frozen-lockfile
bun run --cwd bb-plugin-hidden-subthreads build
bb plugin install ./bb-plugin-hidden-subthreads
```

Enable **Hidden Subthreads** in BB Settings under Plugins. No server configuration or credentials are required.

## Status behavior

The plugin queries non-archived threads on the BB server with `includeHidden: true`, invalidates its RPC query on thread lifecycle events, and rolls each matching hidden descendant up to its nearest visible, non-archived ancestor. Hidden threads that are archived or have no visible ancestor are ignored.

| Hidden child state                                        | Shown in parent composer card | Sets parent sidebar busy status |
| --------------------------------------------------------- | ----------------------------- | ------------------------------- |
| `active`                                                  | Yes, marked Active            | Yes (`tone: "running"`)         |
| `starting` or `idle` with `runtimeStatus: "provisioning"` | Yes, marked Starting          | Yes (`tone: "running"`)         |
| `stopping`                                                | Yes, marked Stopping          | Yes (`tone: "running"`)         |
| `pending`                                                 | Yes, marked Pending           | Yes (`tone: "running"`)         |
| `error`                                                   | Yes, marked Error             | No                              |
| `idle`                                                    | No                            | No                              |
| `isArchived: true`                                        | No                            | No                              |

When at least one hidden child is in flight, the card header uses BB's active style and the parent sidebar row shows a running status with the count of running hidden children. Once all hidden children leave in-flight states, the parent sidebar status clears automatically. If only failed hidden children remain, the card stays visible in its muted state so failures remain easy to inspect. Once every hidden child settles to `idle`, the card disappears.

Inside the expanded card, each row links to the hidden child thread and shows its full thread ID and agent provider so duplicate titles remain distinct. Plain click navigates inside BB, while Cmd-click, Ctrl-click, middle-click, and copy-link keep native link behavior.

## Sidebar compatibility

Parent busy status uses BB's `experimental_setThreadRowStatus` content-script API, which both BB's built-in **Thread list** and the **Threads with PRs** plugin read through `useSidebarThreadRowStatus()`. The composer card mounts in the standard thread composer banner slot with `chrome: "bare"` using BB's `experimental_CollapsibleStackCard` and host theme tokens, so it works with light, dark, and third-party themes.
