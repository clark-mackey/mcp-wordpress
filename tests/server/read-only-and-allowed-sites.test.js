/**
 * MCP_WORDPRESS_READ_ONLY hides every write tool; MCP_WORDPRESS_ALLOWED_SITES drops every other configured site at
 * load. Together they give a read-only server for any session and a site-locked edit server per client folder.
 */
import { vi } from "vitest";
import { ToolRegistry } from "@/server/ToolRegistry.js";
import { READ_ONLY_TOOLS } from "@/server/readOnlyTools.js";

const { mockAccess, mockReadFile } = vi.hoisted(() => ({ mockAccess: vi.fn(), mockReadFile: vi.fn() }));
vi.mock("dotenv", () => ({ default: { config: vi.fn(() => ({})) } }));
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, promises: { ...actual.promises, access: mockAccess, readFile: mockReadFile } };
});
const { ServerConfiguration } = await import("@/config/ServerConfiguration.js");

function registeredToolNames() {
  const names = [];
  const server = { registerTool: vi.fn((name) => names.push(name)), server: { setRequestHandler: vi.fn() } };
  new ToolRegistry(server, new Map([["default", {}]])).registerAllTools();
  return names;
}

afterEach(() => vi.unstubAllEnvs());

describe("MCP_WORDPRESS_READ_ONLY", () => {
  it("registers only allowlisted read tools, and every allowlisted name is a real tool", () => {
    vi.stubEnv("MCP_WORDPRESS_READ_ONLY", "false");
    const all = registeredToolNames();
    vi.stubEnv("MCP_WORDPRESS_READ_ONLY", "true");
    const readOnly = registeredToolNames();

    expect(readOnly.length).toBe(READ_ONLY_TOOLS.size);
    expect(readOnly.every((name) => READ_ONLY_TOOLS.has(name))).toBe(true);
    expect(all.filter((name) => READ_ONLY_TOOLS.has(name)).sort()).toEqual([...READ_ONLY_TOOLS].sort());
    // wp_seopress_test_sitemap only runs a diagnostic, but it is a POST.
    const writes = [
      "wp_update_page",
      "wp_edit_content",
      "wp_delete_post",
      "wp_upload_media",
      "wp_seopress_test_sitemap",
    ];
    for (const write of writes) {
      expect(all).toContain(write);
      expect(readOnly).not.toContain(write);
    }
  });

  it("rejects a value other than true or false", () => {
    vi.stubEnv("MCP_WORDPRESS_READ_ONLY", "yes");
    expect(() => new ToolRegistry({}, new Map([["default", {}]]))).toThrow(/MCP_WORDPRESS_READ_ONLY/);
  });
});

describe("MCP_WORDPRESS_ALLOWED_SITES", () => {
  const site = (id) => ({
    id,
    name: `Site ${id}`,
    config: {
      WORDPRESS_SITE_URL: `https://${id}.example.com`,
      WORDPRESS_USERNAME: "editor",
      WORDPRESS_APP_PASSWORD: "abcd1234efgh5678",
    },
  });

  async function load(allowed) {
    vi.stubEnv("MCP_WORDPRESS_CONFIG", "/tmp/allowed-sites-test.json");
    vi.stubEnv("MCP_WORDPRESS_ALLOW_MULTI_SITE", "true");
    vi.stubEnv("MCP_WORDPRESS_ALLOWED_SITES", allowed);
    mockAccess.mockResolvedValue(undefined);
    mockReadFile.mockResolvedValue(JSON.stringify({ sites: [site("site1"), site("site2"), site("site3")] }));
    return ServerConfiguration.getInstance().loadClientConfigurations();
  }

  it("loads only the named sites", async () => {
    const { clients, configs } = await load(" site2 , site3 ");
    expect([...clients.keys()]).toEqual(["site2", "site3"]);
    expect(configs.map((c) => c.id)).toEqual(["site2", "site3"]);
    expect(ServerConfiguration.getInstance().getLoadInfo().siteIds).toEqual(["site2", "site3"]);
  });

  it("restricts the hosted MCP_WORDPRESS_CONFIG_JSON source too", async () => {
    vi.stubEnv("MCP_TRANSPORT", "http");
    vi.stubEnv("MCP_WORDPRESS_ALLOW_MULTI_SITE", "true");
    vi.stubEnv("MCP_WORDPRESS_ALLOWED_SITES", "site1");
    vi.stubEnv("MCP_WORDPRESS_CONFIG_JSON", JSON.stringify({ sites: [site("site1"), site("site2")] }));
    const { clients } = await ServerConfiguration.getInstance().loadClientConfigurations();
    expect([...clients.keys()]).toEqual(["site1"]);
  });

  it("loads every site when unset", async () => {
    const { clients } = await load("");
    expect([...clients.keys()]).toEqual(["site1", "site2", "site3"]);
  });

  it.each([["site9"], ["site1,site9"], [","]])(
    "refuses to start for %s, naming the configured sites",
    async (value) => {
      await expect(load(value)).rejects.toThrow(
        /MCP_WORDPRESS_ALLOWED_SITES.*Configured site IDs: site1, site2, site3/,
      );
    },
  );

  it("refuses a default site outside the allowlist", async () => {
    vi.stubEnv("MCP_WORDPRESS_DEFAULT_SITE", "site1");
    await expect(load("site2")).rejects.toThrow(/MCP_WORDPRESS_DEFAULT_SITE.*site1.*is not configured.*site2/);
  });
});
