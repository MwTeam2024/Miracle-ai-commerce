import { adminQuery, type AdminGraphql } from "../shopify/admin.server";

// Is our chat widget (theme app embed "chat-embed" in extensions/chat-widget) switched on in the live theme?
// Shopify keeps app embed state in the main theme's config/settings_data.json (needs the read_themes scope).

export const EMBED_HANDLE = "chat-embed";

const MAIN_THEME_SETTINGS = `#graphql
  query MainThemeSettings {
    themes(roles: [MAIN], first: 1) {
      nodes {
        id
        name
        files(filenames: ["config/settings_data.json"], first: 1) {
          nodes {
            filename
            body { ... on OnlineStoreThemeFileBodyText { content } }
          }
        }
      }
    }
  }`;

/** settings_data.json may start with a comment block, and "current" may name a preset. */
export function embedEnabledIn(settingsData: string, handle = EMBED_HANDLE): boolean {
  const json = JSON.parse(settingsData.replace(/^\s*\/\*[\s\S]*?\*\/\s*/, ""));
  const current = typeof json?.current === "string" ? json?.presets?.[json.current] : json?.current;
  const blocks: Record<string, { type?: string; disabled?: boolean }> = current?.blocks ?? {};
  return Object.values(blocks).some(
    (b) => typeof b?.type === "string" && b.type.startsWith("shopify://apps/") && b.type.includes(`/blocks/${handle}/`) && b.disabled !== true,
  );
}

export type EmbedStatus = { enabled: boolean | null; theme: string | null; error?: string };

export async function appEmbedStatus(admin: AdminGraphql): Promise<EmbedStatus> {
  try {
    const data = await adminQuery(admin, MAIN_THEME_SETTINGS);
    const theme = data?.themes?.nodes?.[0];
    if (!theme) return { enabled: null, theme: null, error: "No published theme" };
    const content = theme.files?.nodes?.[0]?.body?.content;
    if (typeof content !== "string") return { enabled: false, theme: theme.name };
    return { enabled: embedEnabledIn(content), theme: theme.name };
  } catch (err: any) {
    // Missing read_themes scope or a theme file we cannot parse: unknown, not "off".
    return { enabled: null, theme: null, error: String(err?.message ?? err).slice(0, 200) };
  }
}

/** Opens the theme editor with our app embed switched on (merchant still clicks Save). */
export function appEmbedDeepLink(shop: string, apiKey: string | undefined, handle = EMBED_HANDLE): string {
  const base = `https://${shop}/admin/themes/current/editor?context=apps`;
  return apiKey ? `${base}&activateAppId=${encodeURIComponent(apiKey)}/${handle}` : base;
}
