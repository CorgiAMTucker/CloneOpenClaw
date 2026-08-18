import { describe, expect, it, vi } from "vitest";

const cliProviderMock = vi.hoisted(() => vi.fn());
const providerAuthMock = vi.hoisted(() => vi.fn());
vi.mock("../agents/model-selection-cli.js", () => ({ isCliProvider: cliProviderMock }));
vi.mock("../plugins/active-runtime-registry.js", () => ({
  runtimeProviderRegistersAuth: providerAuthMock,
}));
const setupAuthMock = vi.hoisted(() => vi.fn());
vi.mock("../plugins/setup-registry.runtime.js", () => ({
  pluginSetupProviderRegistersAuth: setupAuthMock,
}));

import {
  formatAuthWizardCommandLine,
  isCliBackedAuthWizardProvider,
  resolveCodexCliBin,
  resolveLocalAuthSpawnInvocation,
} from "./tui.js";

describe("isCliBackedAuthWizardProvider", () => {
  it("diverts CLI-backed providers without registered auth to the picker", () => {
    cliProviderMock.mockReturnValue(true);
    providerAuthMock.mockReturnValue(false);
    setupAuthMock.mockReturnValue(false);
    expect(isCliBackedAuthWizardProvider("claude-cli", {})).toBe(true);
  });

  it("keeps the direct flow when a plugin registers auth under the same id", () => {
    cliProviderMock.mockReturnValue(true);
    providerAuthMock.mockReturnValue(true);
    setupAuthMock.mockReturnValue(false);
    expect(isCliBackedAuthWizardProvider("dual-cli", {})).toBe(false);
  });

  it("keeps the direct flow when auth is only visible through setup metadata", () => {
    // Scoped/embedded registries may leave the process-global registry empty;
    // the setup-metadata contract must still surface the plugin's auth.
    cliProviderMock.mockReturnValue(true);
    providerAuthMock.mockReturnValue(false);
    setupAuthMock.mockReturnValue(true);
    expect(isCliBackedAuthWizardProvider("dual-cli", {})).toBe(false);
  });

  it("never diverts the explicit OpenAI codex delegation or plain providers", () => {
    cliProviderMock.mockReturnValue(true);
    providerAuthMock.mockReturnValue(false);
    setupAuthMock.mockReturnValue(false);
    expect(isCliBackedAuthWizardProvider("openai", {})).toBe(false);
    cliProviderMock.mockReturnValue(false);
    expect(isCliBackedAuthWizardProvider("anthropic", {})).toBe(false);
  });
});

describe("formatAuthWizardCommandLine", () => {
  it("keeps simple commands unquoted", () => {
    expect(
      formatAuthWizardCommandLine({
        command: "/usr/local/bin/codex",
        args: ["login"],
        platform: "linux",
      }),
    ).toEqual({ commandLine: "/usr/local/bin/codex login", pasteable: true });
  });

  it("double-quotes spaced Windows shim paths for cmd.exe", () => {
    expect(
      formatAuthWizardCommandLine({
        command: "C:\\Program Files\\Codex\\codex.bat",
        args: ["login"],
        platform: "win32",
      }),
    ).toEqual({ commandLine: '"C:\\Program Files\\Codex\\codex.bat" login', pasteable: true });
  });

  it("quotes shell metacharacters beyond whitespace", () => {
    expect(
      formatAuthWizardCommandLine({
        command: "/opt/fnm/$version/bin/node",
        args: ["/opt/a&b/openclaw.mjs", "models", "auth", "login"],
        platform: "linux",
      }),
    ).toEqual({
      commandLine: "'/opt/fnm/$version/bin/node' '/opt/a&b/openclaw.mjs' models auth login",
      pasteable: true,
    });
    expect(
      formatAuthWizardCommandLine({
        command: "C:\\Tools\\a&b\\codex.exe",
        args: ["login"],
        platform: "win32",
      }),
    ).toEqual({ commandLine: '"C:\\Tools\\a&b\\codex.exe" login', pasteable: true });
    expect(
      formatAuthWizardCommandLine({
        command: "C:\\Users\\%USERNAME%\\codex.exe",
        args: ["login"],
        platform: "win32",
      }),
    ).toEqual({
      commandLine: '"C:\\Users\\%USERNAME%\\codex.exe" login',
      pasteable: false,
    });
  });

  it("single-quotes spaced POSIX paths and escapes embedded quotes", () => {
    expect(
      formatAuthWizardCommandLine({
        command: "/Users/o'brien/My Tools/node",
        args: ["/opt/open claw/openclaw.mjs", "models", "auth", "login"],
        platform: "darwin",
      }),
    ).toEqual({
      commandLine:
        "'/Users/o'\\''brien/My Tools/node' '/opt/open claw/openclaw.mjs' models auth login",
      pasteable: true,
    });
  });
});

describe("resolveCodexCliBin", () => {
  it("returns null or a valid Codex executable path", async () => {
    const result = await resolveCodexCliBin();
    if (result === null) {
      expect(result).toBeNull();
      return;
    }
    expect(typeof result).toBe("string");
    expect(result.length).toBeGreaterThan(0);
    expect(result).toContain("codex");
  });
});

describe("resolveLocalAuthSpawnInvocation", () => {
  it("wraps Windows cmd shims through cmd.exe", () => {
    expect(
      resolveLocalAuthSpawnInvocation({
        command: "C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd",
        args: ["login"],
        platform: "win32",
      }),
    ).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", "C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd login"],
      options: { windowsHide: true, windowsVerbatimArguments: true },
    });
  });

  it("wraps spaced Windows bat shim paths with outer command-line quoting", () => {
    expect(
      resolveLocalAuthSpawnInvocation({
        command: "C:\\Program Files\\Codex\\codex.bat",
        args: ["login"],
        platform: "win32",
      }),
    ).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", '""C:\\Program Files\\Codex\\codex.bat" login"'],
      options: { windowsHide: true, windowsVerbatimArguments: true },
    });
  });

  it("keeps direct execution for non-wrapper commands", () => {
    expect(
      resolveLocalAuthSpawnInvocation({
        command: "/usr/local/bin/codex",
        args: ["login"],
        platform: "linux",
      }),
    ).toStrictEqual({ command: "/usr/local/bin/codex", args: ["login"], options: {} });
    expect(
      resolveLocalAuthSpawnInvocation({
        command: "C:\\tools\\codex.exe",
        args: ["login"],
        platform: "win32",
      }),
    ).toStrictEqual({ command: "C:\\tools\\codex.exe", args: ["login"], options: {} });
  });
});
