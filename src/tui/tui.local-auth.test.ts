import { describe, expect, it } from "vitest";
import {
  formatAuthWizardCommandLine,
  resolveCodexCliBin,
  resolveLocalAuthSpawnInvocation,
} from "./tui.js";

describe("formatAuthWizardCommandLine", () => {
  it("keeps simple commands unquoted", () => {
    expect(
      formatAuthWizardCommandLine({
        command: "/usr/local/bin/codex",
        args: ["login"],
        platform: "linux",
      }),
    ).toBe("/usr/local/bin/codex login");
  });

  it("double-quotes spaced Windows shim paths for cmd.exe", () => {
    expect(
      formatAuthWizardCommandLine({
        command: "C:\\Program Files\\Codex\\codex.bat",
        args: ["login"],
        platform: "win32",
      }),
    ).toBe('"C:\\Program Files\\Codex\\codex.bat" login');
  });

  it("quotes shell metacharacters beyond whitespace", () => {
    expect(
      formatAuthWizardCommandLine({
        command: "/opt/fnm/$version/bin/node",
        args: ["/opt/a&b/openclaw.mjs", "models", "auth", "login"],
        platform: "linux",
      }),
    ).toBe("'/opt/fnm/$version/bin/node' '/opt/a&b/openclaw.mjs' models auth login");
    expect(
      formatAuthWizardCommandLine({
        command: "C:\\Tools\\a&b\\codex.exe",
        args: ["login"],
        platform: "win32",
      }),
    ).toBe('"C:\\Tools\\a&b\\codex.exe" login');
    expect(
      formatAuthWizardCommandLine({
        command: "C:\\Users\\%USERNAME%\\codex.exe",
        args: ["login"],
        platform: "win32",
      }),
    ).toBe('"C:\\Users\\%USERNAME%\\codex.exe" login');
  });

  it("single-quotes spaced POSIX paths and escapes embedded quotes", () => {
    expect(
      formatAuthWizardCommandLine({
        command: "/Users/o'brien/My Tools/node",
        args: ["/opt/open claw/openclaw.mjs", "models", "auth", "login"],
        platform: "darwin",
      }),
    ).toBe("'/Users/o'\\''brien/My Tools/node' '/opt/open claw/openclaw.mjs' models auth login");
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
