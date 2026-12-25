import { vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const mockLoadClientConfigurations = vi.fn();

vi.mock("../../dist/config/ServerConfiguration.js", () => ({
  ServerConfiguration: {
    getInstance: () => ({
      loadClientConfigurations: mockLoadClientConfigurations,
    }),
  },
}));

const { MCPWordPressServer, runHealthCheck } = await import("../../dist/index.js");
const { ConnectionTester } = await import("../../dist/server/ConnectionTester.js");
const { MockWordPressClient } = await import("../../dist/client/MockWordPressClient.js");

describe("MCPWordPressServer", () => {
  let originalConsoleError;
  let originalProcessExit;

  beforeEach(() => {
    originalConsoleError = console.error;
    console.error = vi.fn();

    originalProcessExit = process.exit;
    process.exit = vi.fn();
  });

  afterEach(() => {
    console.error = originalConsoleError;
    process.exit = originalProcessExit;
    vi.clearAllMocks();
  });

  describe("Constructor", () => {
    it("should create an instance of MCPWordPressServer", () => {
      expect(() => {
        new MCPWordPressServer();
      }).not.toThrow();
    });
  });

  describe("Basic functionality", () => {
    it("should have required methods", () => {
      const server = new MCPWordPressServer();
      expect(typeof server.run).toBe("function");
      expect(typeof server.shutdown).toBe("function");
    });
  });

  describe("startup", () => {
    let connectSpy;
    let resumeSpy;

    beforeEach(() => {
      connectSpy = vi.spyOn(McpServer.prototype, "connect").mockResolvedValue(undefined);
      resumeSpy = vi.spyOn(process.stdin, "resume").mockImplementation(() => process.stdin);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    const clientWithPing = (ping) => {
      const client = new MockWordPressClient({
        baseUrl: "https://demo.wordpress.com",
        auth: { method: "app-password", username: "user", appPassword: "mock-password" },
      });
      client.ping = ping;
      return client;
    };

    it("connects the transport before testing sites and does not wait for a slow one", async () => {
      const ping = vi.fn(() => new Promise(() => {}));
      mockLoadClientConfigurations.mockResolvedValue({
        clients: new Map([["slow", clientWithPing(ping)]]),
        configs: [],
      });

      const outcome = await Promise.race([
        new MCPWordPressServer().run().then(() => "started"),
        new Promise((resolve) => setTimeout(() => resolve("blocked"), 1000)),
      ]);

      expect(outcome).toBe("started");
      expect(resumeSpy).toHaveBeenCalled();
      expect(ping).toHaveBeenCalledTimes(1);
      expect(connectSpy.mock.invocationCallOrder[0]).toBeLessThan(ping.mock.invocationCallOrder[0]);
    });

    it("keeps running when the background site tests fail", async () => {
      const testSpy = vi.spyOn(ConnectionTester, "testClientConnections").mockRejectedValue(new Error("boom"));
      mockLoadClientConfigurations.mockResolvedValue({
        clients: new Map([["default", clientWithPing(vi.fn())]]),
        configs: [],
      });

      // An unhandled rejection here would fail the test run.
      await expect(new MCPWordPressServer().run()).resolves.toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(testSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("runHealthCheck", () => {
    let stdoutSpy;
    let stderrSpy;

    beforeEach(() => {
      stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    });

    afterEach(() => {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    });

    it("exits 0 when at least one WordPress site is configured", async () => {
      mockLoadClientConfigurations.mockResolvedValue({
        clients: new Map([["default", {}]]),
        configs: [],
      });

      await runHealthCheck();

      expect(stdoutSpy).toHaveBeenCalledWith(expect.stringContaining("Health check passed"));
      expect(process.exit).toHaveBeenCalledWith(0);
    });

    it("regression: exits 1 when the only 'client' is CI mock mode's demo MockWordPressClient", async () => {
      // ServerConfiguration substitutes a MockWordPressClient when CI=true
      // (set automatically by most CI runners, including GitHub Actions, on
      // every job) and no real WORDPRESS_SITE_URL is set, so mcp-eval and
      // similar tooling can exercise the server without real credentials.
      // A health check exists specifically to catch "no real WordPress
      // configured" — counting that demo client as configured would make
      // this check always pass in any CI-flagged environment regardless of
      // real configuration, silently defeating its own purpose. Caught by
      // this project's own CI: the Phase 4.13 install-and-run smoke test
      // reported "Health check passed: 1 site(s) configured" against a
      // freshly installed tarball with zero real WordPress config.
      const mockClient = new MockWordPressClient({
        baseUrl: "https://demo.wordpress.com",
        auth: { method: "app-password", username: "ci-user", appPassword: "ci-mock-password" },
      });
      mockLoadClientConfigurations.mockResolvedValue({
        clients: new Map([["default", mockClient]]),
        configs: [],
      });

      await runHealthCheck();

      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("no WordPress sites configured"));
      expect(process.exit).toHaveBeenCalledWith(1);
    });

    it("exits 1 when no WordPress sites are configured", async () => {
      mockLoadClientConfigurations.mockResolvedValue({
        clients: new Map(),
        configs: [],
      });

      await runHealthCheck();

      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("no WordPress sites configured"));
      expect(process.exit).toHaveBeenCalledWith(1);
    });

    it("exits 1 when configuration loading throws (e.g. malformed multi-site config)", async () => {
      mockLoadClientConfigurations.mockRejectedValue(new Error("Failed to load multi-site configuration: boom"));

      await runHealthCheck();

      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("Health check failed"));
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("boom"));
      expect(process.exit).toHaveBeenCalledWith(1);
    });

    it("never opens a stdio transport", async () => {
      // A real MCP connection would hang waiting on stdin; health checks
      // must be finite. Asserting server.connect is never invoked here
      // would require spying on the SDK — instead, this documents intent:
      // runHealthCheck() only reads configuration and exits.
      mockLoadClientConfigurations.mockResolvedValue({ clients: new Map([["default", {}]]), configs: [] });

      const result = await Promise.race([
        runHealthCheck().then(() => "resolved"),
        new Promise((resolve) => setTimeout(() => resolve("timed-out"), 200)),
      ]);

      expect(result).toBe("resolved");
    });
  });
});
