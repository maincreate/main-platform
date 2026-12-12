# Main{Create}

**From idea to running hardware.**

Main{Create} is a self-hosted development platform that connects GitHub, AI assistants, your own build machines, and physical devices. Build, deploy, observe, and iterate on software using infrastructure you already own.

Instead of asking an assistant to stop at a code change, give it a controlled path to build artifacts, compatible hardware and real-world feedback. Main{Create} coordinates the work; GitHub remains the source of truth, and your builders perform the execution.

[Website](https://maincreate.com) · [Builder setup](https://maincreate.com/docs/) · [Builder source](https://github.com/maincreate/main-builders)

## Current state — 0.9 series

This is pre-1.0 software for self-hosted development and experimentation. The controller source currently identifies version 0.9.3. Capability availability depends on installed toolkit versions, host version, hardware compatibility, and operator configuration.

| Area | Available in the current platform |
| --- | --- |
| Source | GitHub App connection, repository synchronization, project requirements and self-hosted Actions integration |
| Builders | Managed Linux ARM64 and x64 Host Service, enrollment, runner provisioning, health, controlled upgrades and managed reboot with boot proof |
| Toolbox | Versioned toolkit catalog, installation and readiness reporting, refresh and toolkit-version runner labels |
| Build | GitHub Actions on eligible self-hosted builders, typed jobs, logs and artifacts |
| Deploy | Firmware deployment to compatible connected ESP32 devices from verified successful builds; target-specific validation and archive provenance |
| Observe | USB inventory, bounded serial capture and rolling serial buffers; builder-local camera preview, recording and diagnostics on supported cameras |
| AI | Authenticated MCP discovery, inspection, planning, execution, jobs and assets; optional ChatGPT secure tunnel or private MCP aggregator |
| Operate | Workspace topology, builder and device status, scoped maintenance actions, configurable remote logging and rolling artifact retention |

Typed synthetic device input is a pilot, not a general-purpose hardware control or automated test guarantee. macOS and Windows managed Host Service support, arbitrary hardware flashing and universal toolchain coverage are not advertised as available. No hosted signup is offered.

## The development loop

1. Connect GitHub and select the organization or repository that owns the project.
2. Enroll a Linux builder and provision its GitHub Actions runner.
3. Install and validate the required toolkit. Workflows can target verified toolkit-version labels rather than a particular machine; OS and architecture remain compatibility constraints.
4. Push changes from an editor or assistant, run CI and inspect the resulting artifact.
5. Select a compatible connected device and deploy a verified firmware image. A successful build by itself does not establish device compatibility.
6. Observe device behavior through supported serial and camera capabilities, use the evidence to inform the next change, and repeat.

The portal exposes projects, builders, jobs, connected devices, toolbox, topology and settings. MCP gives an authenticated assistant access to supported operations without exposing an unrestricted shell. Operations are subject to the relevant capability policy, host configuration and validation checks; approval requirements are operation-specific.

## Architecture

```mermaid
flowchart LR
  Editor[Editor or AI assistant] --> GitHub[GitHub repositories and Actions]
  Editor -->|Authenticated MCP| Controller[MainCreate controller]
  Controller --> GitHub
  Controller --> Builder[Managed Linux builder]
  GitHub -->|Self-hosted runner jobs| Builder
  Builder --> Device[Compatible USB device]
  Device -->|Serial feedback| Builder
  Camera[Supported camera] --> Builder
  Builder -->|Status, logs and artifacts| Controller
```

The controller manages enrollment, capability discovery, orchestration and policy. The Host Service manages the machine-local runner, toolkits and supported peripherals. The capability registry describes typed operations; a catalog entry alone does not prove an installed or validated capability.

## Quick start: self-host the controller

Start the portal using the root Dockerfile or the optional repository-root `compose.yaml`. Node.js 22+ is required for local development. The container listens on port 3000 and requires persistent writable storage at `/data` (Node UID 1000).

```sh
docker build -t maincreate-platform .
docker volume create maincreate-data
docker run --rm --name maincreate-platform -p 127.0.0.1:13000:3000 \
  -v maincreate-data:/data maincreate-platform
```

Open `http://127.0.0.1:13000/setup` locally or use a trusted private HTTPS route. Create the initial administrator with a password of at least 12 characters. GitHub, builders and AI integration are optional subsequent connections.

**Protect first use:** the first person to reach an unclaimed instance can register. Restrict access until the initial administrator exists. Do not expose the application or MCP listener indiscriminately to the internet. Back up the controller state and encryption key; keep persistent storage attached across upgrades.

### Connect GitHub

Use the portal's GitHub connection flow and select an eligible installation. The default public GitHub App client identity supports device authorization; an operator may override it with `MAIN_GITHUB_CLIENT_ID` for a separate installation. Grant only the permissions required for the features you use. Runner management, source access and repository writes require appropriate authorization. Never paste an App private key into the OAuth device authorization form.

### Enroll a builder

In **Builders → Add a Build Machine**, choose Linux ARM64 (for example Raspberry Pi OS 64-bit) or Linux x64 (for example a Debian or Ubuntu host). Use the architecture-specific installer generated by your own controller. It verifies the published host binary checksum.

Pair over SSH, independently verify the fingerprint, complete GitHub registration, and confirm the host and runner are online. Install and validate the relevant toolkit separately. See the [builder repository](https://github.com/maincreate/main-builders) for lifecycle and diagnostic commands.

### Connect an AI assistant (optional)

Use **Settings → Connect ChatGPT** for the managed OpenAI Secure MCP Tunnel. Configure the tunnel in your own account, enter its ID and scoped runtime key, and save. The controller encrypts the runtime key and starts its local MCP gateway and pinned tunnel client. A healthy tunnel does not imply the ChatGPT plugin is installed.

Alternatively, use an authenticated private MCP aggregator such as MetaMCP. Disabling the bundled tunnel does not disable the separate MCP listener. The listener binds to loopback by default; only bind to a private network interface with a strong `MAIN_MCP_TOKEN` and appropriate network controls. Do not run two transports under the same tunnel ID.

See [secure tunnel setup](docs/openai-secure-mcp-tunnel.md) and [capability fabric](docs/capability-fabric.md). Older design documents may describe earlier release boundaries.

## Repository boundaries

- **[main-platform](https://github.com/maincreate/main-platform)** — controller, portal, MCP gateway, capability policy and deployment configuration (this repository).
- **[main-builders](https://github.com/maincreate/main-builders)** — distributed Host Service, runner adapters and installers.
- **[main-marketplace](https://github.com/maincreate/main-marketplace)** — toolkit, SDK and hardware catalog (shown as Toolbox in the product).
- **[main-create](https://github.com/maincreate/main-create)** — public website and builder documentation.

Builder and catalog source is vendored at pinned revisions in `vendor-lock.json`. Update the owning repository first, synchronize the listed paths and lock, and validate before promoting.

## Development and release verification

```sh
npm test
npm run docs:check
node scripts/verify-vendor.mjs ../main-builders ../main-marketplace
```

The vendor verification command assumes the two source checkouts are present. When upgrading an existing installation, preserve the controller `/data` volume, any external master key and Host Service enrollment. Older installations may require migration to `MAIN_` environment keys, `maincreate-host.service`, and the current state paths. Follow the relevant migration instructions before changing a running host.

Treat successful CI, deployment of the exact commit, controller health, and enrolled Host Service versions as separate release checks. Verify each independently; do not infer a working deployment from a green build.

See [architecture](docs/mvp-architecture.md), [portal API](portal/README.md), [workspace topology](docs/workspace-topology.md), and [device discovery](docs/device-discovery-and-sdk-catalog.md) for technical background.
