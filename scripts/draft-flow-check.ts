import { strict as assert } from "node:assert";
import type { Page } from "playwright-core";

/**
 * UI acceptance for #35: create a draft in the gallery, edit and review it,
 * then create one from an archive series. Runs at the end of the screenshot
 * capture, after all review images have been taken.
 */
export async function verifyDraftFlow(page: Page): Promise<void> {
  await page.locator("#tab-drafts").click();
  await page.locator("#new-draft-toggle").click();
  await page.locator("#nd-format").waitFor();
  assert.equal(await page.evaluate("document.activeElement?.id"), "nd-format", "form keeps focus in the first field");
  await page.locator("#nd-format").selectOption("feed");
  await page.locator("#nd-caption").fill("Neuer Entwurf aus der Galerie");
  await page.locator('#new-draft-host input[type=checkbox][value="as_000000000001"]').check();
  await page.locator("#nd-create").click();
  await page.locator("#draft-title").waitFor();
  assert.match(await page.locator("#draft-title").innerText(), /Neuer Entwurf aus der Galerie/u, "form creates the draft");
  const id = await page.evaluate("document.querySelector('.draft-switcher button.active')?.dataset.draft ?? ''") as string;
  assert.ok(id.startsWith("dr_"), "the created draft opens in the editor");

  await page.locator('[data-tab="post"]').click();
  await page.locator("#caption").fill("Geprüfte Caption");
  await page.locator("#back-to-gallery").click();
  await page.locator("#gallery-section:not(.hidden-way)").waitFor();
  assert.match(
    await page.locator(`#draft-gallery .gallery-card[data-draft="${id}"]`).innerText(),
    /Geprüfte Caption/u,
    "caption edit survives navigation",
  );
  await page.locator(`#draft-gallery .gallery-card[data-draft="${id}"]`).click();
  await page.locator("#sheet-open").click();
  await page.locator("#sheet-content .sheet-caption").waitFor();
  assert.match(await page.locator("#sheet-content .sheet-caption").innerText(), /Geprüfte Caption/u, "draft is reviewable");
  await page.locator("#sheet-close").click();

  await page.locator("#tab-archive").click();
  await page.locator("#series-grid .series-card").first().waitFor();
  await page.locator('.series-card[data-series="art_jub"] .series-menu summary').click();
  await page.locator('[data-series-draft="art_jub"]').click();
  await page.locator("#draft-title").waitFor();
  assert.equal(await page.locator("#lighttable .lt-tile").count(), 2, "series shortcut attaches confirmed photos");
  const token = (await page.locator("meta[name=session-token]").getAttribute("content")) ?? "";
  const linked = await page.evaluate(async (t) => {
    const list = await (await fetch("/api/v1/drafts", { headers: { "x-session-token": t } })).json() as {
      drafts: { id: string }[];
    };
    for (const item of list.drafts) {
      const full = await (await fetch("/api/v1/drafts/" + item.id, { headers: { "x-session-token": t } })).json() as {
        sourceRef: string | null; revision: number; images: unknown[]; sourceKind: string;
      };
      if (full.sourceRef === "art_jub") {
        return { revision: full.revision, images: full.images.length, sourceKind: full.sourceKind };
      }
    }
    return null;
  }, token);
  assert.deepEqual(linked, { revision: 0, images: 2, sourceKind: "article" }, "series draft is linked and at revision 0");
}
