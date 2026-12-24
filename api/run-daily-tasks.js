// This is the "master" file for all scheduled tasks (CommonJS Version)
const { shopifyApi, LATEST_API_VERSION } = require('@shopify/shopify-api');
require('@shopify/shopify-api/adapters/node');
const { Resend } = require('resend');
const { Redis } = require('@upstash/redis');
const { renderReport: renderAbandonedReport } = require('../lib/abandoned-email');
const abandonedFlags = require('../lib/abandoned-flags');
const { partsFingerprint } = require('../lib/abandoned-log');
const { runPresetPriceCheck, renderSection: renderPresetSection } = require('../lib/preset-price-check');
const { shareSavesLine } = require('../lib/share-build');
const { shareCartSavesLine } = require('../lib/share-cart');
const { runHubPinCheck, pinIssueCount, pinLines, appendPinsSection } = require('../lib/hub-pins');
const HC = require('../lib/health-checks');
const NC = require('../lib/nipple-checks');
const { callVendorRun } = require('../lib/vendor-call');
const { safeBerdCheck, renderBerdSection } = require('../lib/berd-decision-check');
const { isSystemHub, collapseProductLine, systemHubsLine, loadRemainingVariants, geometryReviewLine, weightIssueLine } = require('../lib/data-health');

// --- SHARED CONFIGURATION ---
const {
  SHOPIFY_STORE_DOMAIN, SHOPIFY_ADMIN_API_TOKEN, RESEND_API_KEY, REPORT_EMAIL_TO,
  UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN, CRON_SECRET
} = process.env;

const redis = new Redis({ url: UPSTASH_REDIS_REST_URL, token: UPSTASH_REDIS_REST_TOKEN });
const resend = new Resend(RESEND_API_KEY);
const shopify = shopifyApi({
  apiSecretKey: 'not-used-for-admin-token', adminApiAccessToken: SHOPIFY_ADMIN_API_TOKEN,
  isCustomStoreApp: true, hostName: SHOPIFY_STORE_DOMAIN.replace('https://', ''), apiVersion: LATEST_API_VERSION,
});

function getSession() { return { id: 'data-audit-session', shop: SHOPIFY_STORE_DOMAIN, accessToken: SHOPIFY_ADMIN_API_TOKEN, state: 'not-used', isOnline: false }; }

// --- Task 1: Abandoned Build Report Logic ---
// The email text lives in lib/abandoned-email.js, the "looks like a test" checks in lib/abandoned-flags.js (both unit tested).
async function sendAbandonedBuildReport() {
    console.log("Running Task: Send Abandoned Build Report...");
    const builds = await redis.lrange('abandoned_builds', 0, -1);
    if (builds.length === 0) {
        console.log("Report Task: No abandoned builds to report.");
        return { status: 'success', message: 'No builds to report.' };
    }

    // Flag builds that look like tests (never dropped: they stay in the history with is_test = true and are counted in the email's Test line).
    // One read of the last 24 hours from Supabase, then the update of the flagged rows. If Supabase cannot be read, the checks run on today's packets alone;
    // if anything here fails, every build is simply listed as before.
    let tests = [];
    let shownBuilds = builds;
    const repeats = new Map();
    try {
        const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
        const got = await abandonedFlags.fetchRecentRows({ url, key, sinceIso: new Date(Date.now() - 24 * 3600 * 1000).toISOString() });
        const rows = got.ok ? got.rows : builds.map(abandonedFlags.rowFromPacket);
        if (!got.ok) console.warn('Abandoned report: history not read (' + got.reason + '); checking today\'s packets only.');
        const { hard, soft } = abandonedFlags.detectTests(rows, { knownFingerprints: abandonedFlags.loadKnownFingerprints(process.env) });
        if (got.ok && (hard.size || soft.size)) {
            const w = await abandonedFlags.writeFlags({ url, key, rows, hard, soft });
            console.log('Abandoned report: test flags written ' + w.written + ', failed ' + w.failed + '.');
        }
        const already = new Map(rows.filter((r) => r.is_test).map((r) => [abandonedFlags.rowKey(r), r.test_reason]));
        shownBuilds = [];
        for (const b of builds) {
            const k = String(b.buildId || '').slice(0, 80) + '|' + partsFingerprint(b.components);
            if (hard.has(k)) tests.push({ build: b, reason: hard.get(k) });
            else if (already.has(k)) tests.push({ build: b, reason: already.get(k) });
            else { shownBuilds.push(b); if (soft.has(k)) repeats.set(b.buildId, Number(String(soft.get(k)).split(':')[1]) || 0); }
        }
    } catch (e) {
        console.warn('Abandoned report: test checks failed, listing every build.', e.message);
        tests = []; shownBuilds = builds; repeats.clear();
    }

    const report = renderAbandonedReport({ builds: shownBuilds, tests, repeats, shopDomain: SHOPIFY_STORE_DOMAIN });
    if (report) {
        await resend.emails.send({
            from: 'LoamLabs Audit <info@loamlabsusa.com>',
            to: [REPORT_EMAIL_TO],
            subject: report.subject,
            html: report.html
        });
    }

    await redis.del('abandoned_builds');
    return { status: 'success', message: `Report sent for ${shownBuilds.length} builds (${tests.length} test not shown).` };
}

const NEW_EXTRA_QUERY = `query($cursor: String) { products(first: 20, after: $cursor, query: "tag:'component:valvestem' OR tag:'component:freehub' OR tag:'component:hub-kit'") { edges { node { id title status tags onlineStoreUrl metafields(first: 50, namespace: "custom") { edges { node { key value } } } variants(first: 50) { pageInfo { hasNextPage endCursor } edges { node { id title availableForSale metafields(first: 50, namespace: "custom") { edges { node { key value } } } } } } } } pageInfo { hasNextPage endCursor } } }`;
const NEW_VARIANT_PAGE = `query($id: ID!, $cursor: String) { product(id: $id) { variants(first: 50, after: $cursor) { pageInfo { hasNextPage endCursor } edges { node { id title availableForSale metafields(first: 50, namespace: "custom") { edges { node { key value } } } } } } } }`;
const NEW_TARGETS_QUERY = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id availableForSale product { status } } } }`;
const nippleQuery = (cost) => `query($cursor: String) { products(first: 20, after: $cursor, query: "tag:'component:nipple'") { edges { node { id title status tags metafields(first: 30, namespace: "custom") { edges { node { key value } } } variants(first: 100) { edges { node { id title availableForSale metafields(first: 20, namespace: "custom") { edges { node { key value } } } ${cost ? 'inventoryItem { unitCost { amount } }' : ''} } } } } } pageInfo { hasNextPage endCursor } } }`;
/** Nipple products (drafts too) with unit cost when the token may read it, and the variants that have a Watcher rule (best effort: null when Supabase cannot be read). Read only. */
async function runNippleChecks(client) {
    let costReadable = true, products = [];
    for (const cost of [true, false]) {
        products = []; let cursor = null, more = true, guard = 0, failed = false;
        while (more && guard++ < 10) {
            let r; try { r = await client.query({ data: { query: nippleQuery(cost), variables: { cursor } } }); } catch (e) { if (cost) { failed = true; break; } throw e; }
            if (r.body.errors && cost) { failed = true; break; }
            const pg = r.body.data.products; products.push(...pg.edges.map((e) => e.node)); more = pg.pageInfo.hasNextPage; cursor = pg.pageInfo.endCursor;
        }
        if (!failed) { costReadable = cost; break; }
    }
    let ruleVariantIds = null, linkNote = '';
    const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (url && key) {
        try {
            const ids = products.flatMap((p) => p.variants.edges.map((e) => String(e.node.id).split('/').pop()));
            const res = await fetch(`${String(url).replace(/\/$/, '')}/rest/v1/watcher_rules?select=shopify_variant_id&shopify_variant_id=in.(${ids.join(',')})&limit=1000`, { headers: { apikey: key, Authorization: 'Bearer ' + key } });
            if (res.ok) ruleVariantIds = new Set((await res.json()).map((r) => String(r.shopify_variant_id))); else linkNote = ' Velonix links not checked (Supabase answered ' + res.status + ').';
        } catch (e) { linkNote = ' Velonix links not checked (' + String(e && e.message || e).slice(0, 60) + ').'; }
    } else linkNote = ' Velonix links not checked (Supabase not configured).';
    return { results: NC.nippleChecks(products, { ruleVariantIds, costReadable }), note: (costReadable ? '' : ' Unit cost not checked (the token cannot read it).') + linkNote };
}
/** Reads what the new checks need beyond the audit's own products (valves, freehub bodies, kits, and the variants the hubs name as kits or freehubs). Read only. */
async function runNewHealthChecks(client, auditProducts) {
    const extra = []; let cursor = null, more = true, guard = 0;
    while (more && guard++ < 20) {
        const r = await client.query({ data: { query: NEW_EXTRA_QUERY, variables: { cursor } } });
        const pg = r.body.data.products; extra.push(...pg.edges.map((e) => e.node)); more = pg.pageInfo.hasNextPage; cursor = pg.pageInfo.endCursor;
    }
    for (const p of extra) {
        let pi = p.variants.pageInfo, g = 0;
        while (pi && pi.hasNextPage && g++ < 20) { const r = await client.query({ data: { query: NEW_VARIANT_PAGE, variables: { id: p.id, cursor: pi.endCursor } } }); const v = r.body.data.product.variants; p.variants.edges.push(...v.edges); pi = v.pageInfo; }
    }
    const seen = new Set(auditProducts.map((p) => p.id)), products = auditProducts.concat(extra.filter((p) => !seen.has(p.id)));   // hub kits carry the hub tag and are already in the audit list
    const ids = HC.collectTargetIds(products), lookup = new Map();
    for (let i = 0; i < ids.length; i += 100) {
        const slice = ids.slice(i, i + 100);
        const r = await client.query({ data: { query: NEW_TARGETS_QUERY, variables: { ids: slice } } });
        r.body.data.nodes.forEach((n, k) => lookup.set(slice[k], n ? { status: n.product.status, availableForSale: n.availableForSale } : null));
    }
    const sp = await HC.loadSpacingTable(fetch);
    let nip = { results: [], note: '' };
    try { nip = await runNippleChecks(client); } catch (e) { nip = { results: [], note: ' Nipple checks could not run: ' + String(e && e.message || e).slice(0, 80) + '.' }; }
    return { results: HC.runNewChecks({ products, valveProducts: extra.filter((p) => (p.tags || []).includes('component:valvestem')), targetLookup: lookup, table: sp.table }).concat(nip.results), note: 'Step 2 spacing table: ' + sp.source + '.' + nip.note };
}

async function runDataAudit() {
    console.log("Running Task: Data Audit...");
    const PAGINATED_PRODUCTS_QUERY = `query($cursor: String) { products(first: 50, after: $cursor, query: "tag:'component:rim' OR tag:'component:hub' OR tag:'component:spoke' OR tag:'component:nipple'") { edges { node { id title status tags onlineStoreUrl productType vendor createdAt publishedAt variantsCount { count } variants(first: 50) { pageInfo { hasNextPage endCursor } edges { node { id title metafields(first: 50, namespace: "custom") { edges { node { key value } } } } } } metafields(first: 50, namespace: "custom") { edges { node { key value } } } } } pageInfo { hasNextPage endCursor } } }`;
    const client = new shopify.clients.Graphql({ session: getSession() });
    let allProducts = [], hasNextPage = true, cursor = null;
    do {
        const response = await client.query({ data: { query: PAGINATED_PRODUCTS_QUERY, variables: { cursor } } });
        const pageData = response.body.data.products;
        allProducts.push(...pageData.edges.map(edge => edge.node));
        hasNextPage = pageData.pageInfo.hasNextPage; cursor = pageData.pageInfo.endCursor;
    } while (hasNextPage);
    // The first request carries 50 variants per product; products with more get the rest here (a hub with 84 variants was only half checked before).
    for (const p of allProducts) await loadRemainingVariants(client, p);
    
    let errors = { unpublished: [], missingData: [], geometryReview: [] };
    const knownDrafts = HC.knownDraftIds(); let knownDraftCount = 0, knownPlaceholderLines = 0;   // lib/health-known.json: quiet, one line in the email
    const systemHubsSkipped = [];   // System hubs: the seven hub geometry fields are not checked (spoke lengths for System builds come from the I9 chart)
    
    for (const product of allProducts) {
        if (product.tags.includes('audit:exclude')) continue;
        
        const isPublished = product.status === 'ACTIVE' && product.onlineStoreUrl;
        if (!isPublished) { if (knownDrafts.has(String(product.id).split('/').pop())) knownDraftCount++; else errors.unpublished.push(`- **${product.title}**: Status is \`${product.status}\``); continue; }
        
        const productMetafields = Object.fromEntries(product.metafields.edges.map(e => [e.node.key, e.node.value]));
        const productErrors = [];
        const systemHub = isSystemHub(product);
        if (systemHub) systemHubsSkipped.push(product.title);
        const pTitleLower = product.title.toLowerCase(); 
        const isReserveInfinity = pTitleLower.includes('reserve infinity disc turbulent aero');

        // Helper to check for a field on Variant, falling back to Product
        const getMetafield = (vM, key) => vM[key] || productMetafields[key];

        product.variants.edges.forEach(({ node: v }) => {
            const vM = Object.fromEntries(v.metafields.edges.map(e => [e.node.key, e.node.value]));
            
            // Weight check: rim, hub and nipple variants need their OWN weight_g (no product fallback); placeholders and watcher-ignore products are skipped; spokes keep the base-weight rule
            const weightLine = weightIssueLine(product, vM, productMetafields, v.title);
            if (weightLine) productErrors.push(weightLine);

            // --- 2. COMPONENT: RIM (VARIANT CHECKS) ---
            if (product.tags.includes('component:rim')) {
                if (!vM['wheel_spec_rim_size']) productErrors.push(`Variant "${v.title}" missing: \`wheel_spec_rim_size\``);
                if (!vM['wheel_spec_position']) productErrors.push(`Variant "${v.title}" missing: \`wheel_spec_position\``);
                
                if (!getMetafield(vM, 'rim_erd') && !isReserveInfinity) {
                    productErrors.push(`Variant "${v.title}" missing: \`rim_erd\` (No fallback found on Product level)`);
                }
                if (!vM['wheel_spec_internal_width_mm'] && !isReserveInfinity) {
                    productErrors.push(`Variant "${v.title}" missing: \`wheel_spec_internal_width_mm\``);
                }
                if (pTitleLower.includes('rim brake') && !vM['wheel_spec_brake_interface']) {
                    productErrors.push(`Variant "${v.title}" missing: \`wheel_spec_brake_interface\` (Required for Rim Brake)`);
                }
            }

            // --- 3. COMPONENT: HUB (VARIANT CHECKS) ---
            if (product.tags.includes('component:hub')) {
                const hubType = productMetafields['hub_type'];

                // Identity Specs
                if (!vM['wheel_spec_brake_interface']) productErrors.push(`Variant "${v.title}" missing: \`wheel_spec_brake_interface\``);
                if (!vM['wheel_spec_hub_spacing']) productErrors.push(`Variant "${v.title}" missing: \`wheel_spec_hub_spacing\``);

                // Dimension Fallback Logic (Checks Variant, falls back to Product)
                const hubDimensions = [
                    'hub_spoke_hole_diameter', 
                    'hub_flange_diameter_left', 'hub_flange_diameter_right', 
                    'hub_flange_offset_left', 'hub_flange_offset_right'
                ];
                hubDimensions.forEach(key => {
                    if (systemHub) return;
                    if (!getMetafield(vM, key)) {
                        productErrors.push(`Variant "${v.title}" missing: \`${key}\` (No fallback found on Product level)`);
                    }
                });

                // Freehub Fallback Logic (Only for Rear Hubs)
                const isRearHub = pTitleLower.includes('rear') || product.tags.includes('position:rear');
                if (isRearHub) {
                    if (!getMetafield(vM, 'freehub')) productErrors.push(`Variant "${v.title}" missing: \`freehub\``);
                    if (!getMetafield(vM, 'freehub_variant_map')) productErrors.push(`Variant "${v.title}" missing: \`freehub_variant_map\``);
                }

                // Position & Title Match Rule
                const pos = vM['wheel_spec_position'];
                if (!pos) {
                    productErrors.push(`Variant "${v.title}" missing: \`wheel_spec_position\``);
                } else {
                    if (pos.toLowerCase().includes('front') && !pTitleLower.includes('front')) {
                        productErrors.push(`Variant "${v.title}" mismatch: Position is "Front", but 'Front' is missing from Title.`);
                    }
                    if (pos.toLowerCase().includes('rear') && !pTitleLower.includes('rear')) {
                        productErrors.push(`Variant "${v.title}" mismatch: Position is "Rear", but 'Rear' is missing from Title.`);
                    }
                }

                // Straight Pull / System Offset Rule
                if (['Straight Pull', 'System'].includes(hubType) && !systemHub) {
                    if (!vM['hub_sp_offset_spoke_hole_left']) productErrors.push(`Variant "${v.title}" missing: \`hub_sp_offset_spoke_hole_left\``);
                    if (!vM['hub_sp_offset_spoke_hole_right']) productErrors.push(`Variant "${v.title}" missing: \`hub_sp_offset_spoke_hole_right\``);
                }

                // Lacing Override Rule: Only check if "Use Manual Override Field" is actually selected
                const lacingPolicy = getMetafield(vM, 'hub_lacing_policy');
                if (lacingPolicy && lacingPolicy.includes('Use Manual Override Field')) {
                    if (!getMetafield(vM, 'hub_manual_cross_value')) {
                        productErrors.push(`Variant "${v.title}" missing: \`hub_manual_cross_value\` (Required because Manual Override is selected)`);
                    }
                }
            }
        }); 
      
        // --- 4. COMPONENT: HUB (PRODUCT LEVEL CHECKS ONLY) ---
        if (product.tags.includes('component:hub')) {
            const hubType = productMetafields['hub_type'];
            
            // hub_type is essential for the script to function
            if (!hubType) {
                productErrors.push(`Missing Product Field: \`hub_type\``);
            }
        }

        // --- 5. COMPONENT: RIM (PRODUCT LEVEL CHECKS ONLY) ---
        if (product.tags.includes('component:rim')) {
            const reqRimProductFields = ['rim_washer_policy', 'rim_spoke_hole_offset', 'nipple_washer_thickness', 'rim_target_tension_kgf'];
            reqRimProductFields.forEach(key => { if (!productMetafields[key]) productErrors.push(`Missing Product Field: \`${key}\``); });
            if (!productMetafields['rim_depth_mm'] && !isReserveInfinity) productErrors.push(`Missing Product Field: \`rim_depth_mm\``);
        }

        // --- 6. COMPONENT: SPOKE (PRODUCT CHECKS) ---
        if (product.tags.includes('component:spoke')) {
            const reqSpokeProductFields = ['spoke_hub_interface', 'spoke_diameter_spec', 'spoke_model_group', 'spoke_type', 'inventory_monitoring_enabled', 'inventory_alert_threshold'];
            reqSpokeProductFields.forEach(key => { if (!productMetafields[key]) productErrors.push(`Missing Product Field: \`${key}\``); });
            if (productMetafields['spoke_type'] !== 'Berd' && !productMetafields['spoke_cross_section_area_mm2']) {
                productErrors.push(`Missing Product Field: \`spoke_cross_section_area_mm2\``);
            }
        }

        // --- 7. COMPONENT: NIPPLE (PRODUCT CHECKS) ---
        if (product.tags.includes('component:nipple')) {
            if (!productMetafields['rim_compatible_nipple_types']) productErrors.push(`Missing Product Field: \`rim_compatible_nipple_types\``);
        }

        // Hub geometry: a variant value that differs from the product value (review line; nothing when no variant carries its own number)
        if (product.tags.includes('component:hub') && !systemHub) {
            const gl = geometryReviewLine(product.title, productMetafields, product.variants.edges.map(({ node: v }) => ({ title: v.title, metafields: Object.fromEntries(v.metafields.edges.map(e => [e.node.key, e.node.value])) })));
            if (gl) errors.geometryReview.push(gl);
        }

        { const sp = HC.splitKnownPlaceholders(product.id, productErrors); if (sp.suppressed) { knownPlaceholderLines += sp.suppressed; productErrors.length = 0; productErrors.push(...sp.kept); } }
        if (productErrors.length > 0) errors.missingData.push(collapseProductLine(product.title, productErrors, product.variants.edges.length, product.variantsCount && product.variantsCount.count));
    }
    
    // Preset price drift (read only; a clean result adds nothing, a read failure becomes one line)
    const presetResult = await runPresetPriceCheck(client);
    console.log(`Preset price check: ${presetResult.checked} presets, ${presetResult.findings.length} findings.`);
    // Hub pins (read only): the hub-choice masters pin each hub's price; the builder refuses a master whose pin differs from the live hub price. A problem counts as an issue
    // (so the email goes out); a clean result adds ONE line to an email that is going out anyway and never causes one. A failed read is one line, never a crash.
    let pinResult = null;
    try { pinResult = await runHubPinCheck(client); } catch (e) { pinResult = { failed: 'the check failed: ' + String(e && e.message || e).slice(0, 100) }; }
    console.log('Hub pins: ' + pinLines(pinResult).join(' | '));
    // Share Build: a line only when yesterday's (UTC day) saves went above the alert level
    // Shared CART links are counted on the same line (one issue, only above their own alert level)
    const shareLine = [await shareSavesLine(redis, Date.now() - 86400000), await shareCartSavesLine(redis, Date.now() - 86400000)].filter(Boolean).join(' ');
    // New hubs with no Berd decision (read only, from the products already read above; a failure is a log line)
    const berdList = safeBerdCheck(allProducts);
    // New checks (Dec 24, read only): valves and rim depth, Step 2 spacing table, kit targets, freehub bodies and kits, hub style. A failure is one line, never a crashed audit.
    let newChecks = [], newChecksNote = '';
    try { const nc = await runNewHealthChecks(client, allProducts); newChecks = nc.results; newChecksNote = nc.note; } catch (e) { newChecksNote = 'The new checks could not run: ' + String(e && e.message || e).slice(0, 120); console.error(newChecksNote); }
    console.log('New checks: ' + (newChecks.map((r) => r.id + '=' + r.count).join(' ') || 'none'));
    console.log(`Berd decision check: ${berdList.length} new hub(s) without a decision.`);
    const totalIssues = HC.issueCount(newChecks) + berdList.length + errors.unpublished.length + errors.missingData.length + presetResult.findings.length + errors.geometryReview.length + (shareLine ? 1 : 0) + pinIssueCount(pinResult);
    console.log(`Data Audit complete. Found ${totalIssues} total issues.`);
    
    if (totalIssues > 0) {
        let emailHtml = `<h1>Data Health Report (${totalIssues} issues)</h1>`;
        if (errors.unpublished.length > 0) emailHtml += `<hr><h2>Unpublished (${errors.unpublished.length})</h2><ul>${errors.unpublished.map(e => `<li>${e}</li>`).join('')}</ul>`;
        if (errors.missingData.length > 0) emailHtml += `<hr><h2>Missing Data (${errors.missingData.length})</h2><ul>${errors.missingData.map(e => `<li>${e}</li>`).join('')}</ul>`;
        if (errors.geometryReview.length > 0) emailHtml += `<hr><h2>Hub geometry: variant differs from product (${errors.geometryReview.length})</h2><p>The order webhook reads the variant value first. If the variant number is the intended per-spacing value, remove or update the product-level copy; if the product copy is the right one, fix the variant.</p><ul>${errors.geometryReview.map(e => `<li>${e}</li>`).join('')}</ul>`;
        emailHtml += renderPresetSection(presetResult);
        emailHtml = appendPinsSection(emailHtml, pinResult);
        if (shareLine) emailHtml += `<hr><h2>Share Build (1)</h2><p>${shareLine}</p>`;
        emailHtml += renderBerdSection(berdList);
        emailHtml += HC.renderChecksSection(newChecks, { note: newChecksNote });
        if (knownDraftCount || knownPlaceholderLines) emailHtml += `<hr><p><small>${knownDraftCount} known drafts (not listed)${knownPlaceholderLines ? `, ${knownPlaceholderLines} known placeholder lines (not listed)` : ''}. Edit lib/health-known.json to change the lists.</small></p>`;
        emailHtml += systemHubsLine(systemHubsSkipped);
        await resend.emails.send({ from: 'LoamLabs Audit <info@loamlabsusa.com>', to: REPORT_EMAIL_TO, subject: `Data Health Report: ${totalIssues} Issues Found`, html: emailHtml });
    }
    return { status: 'success', message: `Audit complete. Found ${totalIssues} issues.` };
}

// --- Task 3: Negative Inventory (Oversell) Audit ---
async function runOversellAudit() {
    console.log("Running Task: Negative Inventory Audit...");
    const OVERSELL_QUERY = `query { productVariants(first: 250, query: "inventory_total:<0") { edges { node { id title sku inventoryQuantity product { id title } } } } }`;
    const client = new shopify.clients.Graphql({ session: getSession() });
    const response = await client.query({ data: { query: OVERSELL_QUERY } });
    const variants = response.body.data.productVariants.edges.map(edge => edge.node);
    if (variants.length === 0) return { status: 'success', message: 'No negative inventory found.' };
    let newIssues = [], snoozedIssues = [];
    for (const variant of variants) {
        if (variant.inventoryQuantity >= 0) continue;
        const redisKey = `oversell_reported:${variant.id}`; 
        const alreadyReported = await redis.get(redisKey);
        const itemData = { title: `${variant.product.title} - ${variant.title}`, sku: variant.sku || 'No SKU', qty: variant.inventoryQuantity, adminUrl: `https://${SHOPIFY_STORE_DOMAIN}/admin/products/${variant.product.id.split('/').pop()}/variants/${variant.id.split('/').pop()}` };
        if (!alreadyReported) {
            newIssues.push(itemData);
            await redis.set(redisKey, 'true', { ex: 604800 });
        } else snoozedIssues.push(itemData);
    }
    if (newIssues.length > 0) {
        const renderTable = (items, color, isNew) => items.map(item => `<tr><td style="padding:10px; border:1px solid #ddd; color: ${isNew ? '#333' : '#777'};"><strong>${item.title}</strong><br><small>SKU: ${item.sku}</small></td><td style="padding:10px; border:1px solid #ddd; text-align:center; color:${color};"><strong>${item.qty}</strong></td><td style="padding:10px; border:1px solid #ddd; text-align:center;"><a href="${item.adminUrl}" style="background:${isNew ? '#000' : '#888'}; color:#fff; padding:5px 10px; text-decoration:none; border-radius:4px; font-size:11px;">View</a></td></tr>`).join('');
        const emailHtml = `<div style="font-family:sans-serif; max-width:600px; color:#333; line-height: 1.5;"><h2 style="color:#d9534f; border-bottom: 2px solid #d9534f; padding-bottom: 10px;">⚠️ New Negative Inventory Alert</h2><p>The following <strong>new</strong> items have fallen into negative stock:</p><table style="width:100%; border-collapse:collapse;"><tr style="background:#f4f4f4;"><th style="padding:10px; border:1px solid #ddd; text-align:left;">Product</th><th style="padding:10px; border:1px solid #ddd;">Qty</th><th style="padding:10px; border:1px solid #ddd;">Action</th></tr>${renderTable(newIssues, 'red', true)}</table>${snoozedIssues.length > 0 ? `<h3 style="color:#666;">Snoozed Issues</h3><table style="width:100%; border-collapse:collapse;">${renderTable(snoozedIssues, '#999', false)}</table>` : ''}</div>`;
        await resend.emails.send({ from: 'LoamLabs Audit <info@loamlabsusa.com>', to: REPORT_EMAIL_TO, subject: `Oversell Alert: ${newIssues.length} New Item(s)`, html: emailHtml });
    }
    return { status: 'success', message: 'Oversell Audit Complete.' };
}

// --- NEW Task 4: Remote Vendor Watcher Trigger (RECONFIGURED FOR OPS DASHBOARD) ---
async function triggerVendorWatcher() {
    console.log("Running Task: Triggering Remote Vendor Watcher...");
    try {
        const response = await fetch('https://loamlabs-ops-dashboard.vercel.app/api/sync', {
            method: 'GET',
            headers: { 'x-loam-secret': CRON_SECRET } 
        });
        const data = await response.json();
        console.log("Vendor Watcher Response:", data);
        return { status: 'success', message: 'Vendor Watcher triggered successfully.' };
    } catch (err) {
        console.error("Vendor Watcher Trigger Failed:", err.message);
        return { status: 'error', message: `Trigger failed: ${err.message}` };
    }
}

// --- Task 4b: Project321 Vendor Watcher call (its own request: Project321 is read politely, 5 seconds between pages, so it runs separately and in parallel with task 4) ---
async function triggerProject321Watcher() {
    console.log("Running Task: Triggering Remote Vendor Watcher for Project321...");
    try {
        const response = await fetch('https://loamlabs-ops-dashboard.vercel.app/api/sync?vendor=Project321', {
            method: 'GET',
            headers: { 'x-loam-secret': CRON_SECRET }
        });
        const data = await response.json().catch(() => ({}));
        console.log("Project321 Watcher Response:", response.status, data);
        if (!response.ok) return { status: 'error', message: `Project321 Watcher answered ${response.status}` };
        return { status: 'success', message: 'Project321 Watcher triggered successfully.' };
    } catch (err) {
        console.error("Project321 Watcher Trigger Failed:", err.message);
        return { status: 'error', message: `Trigger failed: ${err.message}` };
    }
}

// --- Task 4c: BOX Vendor Watcher call (Dec 17 2026): boxcomponents.com asks readers to go slowly, so BOX rules are read politely in their own call, in parallel with tasks 4 and 4b. With no BOX rule yet it finds nothing to do. ---
async function triggerBoxWatcher() {
    console.log("Running Task: Triggering Remote Vendor Watcher for BOX...");
    const r = await callVendorRun({ vendor: 'BOX', secret: CRON_SECRET });
    console.log("BOX Watcher Response:", r.httpStatus, r.body);
    return r.result;
}

// --- NEW Task 5: Library SEO Metafield Sync (SEO PROJECT) ---
async function updateLibrarySEO() {
    console.log("Running Task: Update Library SEO Metafield...");
    try {
        const response = await fetch('https://loamlabs-component-api.vercel.app/api/get-components', {
            headers: { 'Referer': 'https://loamlabsusa.com/' }
        });
        
        const data = await response.json();
        if (!data || !data.rims) throw new Error("Invalid API Data");

        let html = `<div class="ll-seo-static-library">`;
        const clean = (val) => (val === null || val === undefined || val === "" || val === "-" || val === "null") ? null : val;

        // --- RIMS (Prioritized for SEO) ---
        html += `<h2>Rim ERD & Weight Database</h2>`;
        const rimsByTitle = data.rims.reduce((acc, item) => {
            if (item?.Title) {
                if (!acc[item.Title]) acc[item.Title] = [];
                acc[item.Title].push(item);
            }
            return acc;
        }, {});

        for (const title in rimsByTitle) {
            // CHARACTER LIMIT SAFETY GATE
            if (html.length > 60000) break; 

            const variants = rimsByTitle[title];
            const vendor = variants[0].Vendor || '';
            let specLines = variants.map(v => {
                const erd = clean(v['Variant Metafield: custom.rim_erd [number_decimal]']);
                const weight = clean(v['Variant Metafield: custom.weight_g [number_decimal]']) || clean(v['Metafield: custom.weight_g [number_decimal]']);
                return `${v['Option1 Value']}:ERD ${erd || 'N/A'}${weight ? ',' + weight + 'g' : ''}`;
            });
            html += `<p><strong>${vendor} ${title}</strong>:${[...new Set(specLines)].join('|')}</p>`;
        }

        // --- HUBS (Only if space remains) ---
        if (html.length < 55000) {
            html += `<h2>Hub Technical Specifications</h2>`;
            const hubsByTitle = data.hubs.reduce((acc, item) => {
                if (item?.Title) {
                    if (!acc[item.Title]) acc[item.Title] = [];
                    acc[item.Title].push(item);
                }
                return acc;
            }, {});

            for (const title in hubsByTitle) {
                if (html.length > 64000) break; 
                const rep = hubsByTitle[title][0];
                const fdl = clean(rep['Metafield: custom.hub_flange_diameter_left [number_decimal]']);
                const fdr = clean(rep['Metafield: custom.hub_flange_diameter_right [number_decimal]']);
                const cL = clean(rep['Variant Metafield: custom.hub_lacing_cross_left [number_decimal]']);
                const cR = clean(rep['Variant Metafield: custom.hub_lacing_cross_right [number_decimal]']);
                const sL = clean(rep['Variant Metafield: custom.hub_spoke_count_left [number_decimal]']);
                const sR = clean(rep['Variant Metafield: custom.hub_spoke_count_right [number_decimal]']);

                let engineeringSpecs = '';
                if (cL !== null || cR !== null) {
                    engineeringSpecs += ` Cross Pattern: ${cL ?? 'N/A'}/${cR ?? 'N/A'}.`;
                }
                if (sL !== null || sR !== null) {
                    engineeringSpecs += ` Spoke Distribution: ${sL ?? 'N/A'}/${sR ?? 'N/A'}.`;
                }
                html += `<p><strong>${rep.Vendor || ''} ${title}</strong>:Flange ${fdl || 'N/A'}/${fdr || 'N/A'}</p>`;
            }
        }

        html += `</div>`;
        console.log("Final SEO HTML Length:", html.length);

        const client = new shopify.clients.Graphql({ session: getSession() });
        const pageId = "gid://shopify/Page/152231215411"; // CORRECTED ID

        const mutation = `mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
            metafieldsSet(metafields: $metafields) {
                metafields { id }
                userErrors { field message }
            }
        }`;

        const vars = {
            metafields: [{
                ownerId: pageId,
                namespace: "custom",
                key: "seo_library_content",
                value: html,
                type: "multi_line_text_field"
            }]
        };
        
        const res = await client.query({ data: { query: mutation, variables: vars } });
        
        if (res.body.data.metafieldsSet.userErrors.length > 0) {
            console.error("Shopify Metafield Error:", res.body.data.metafieldsSet.userErrors);
            return { status: 'error' };
        }

        console.log("Library SEO Metafield Updated Successfully.");
        return { status: 'success' };
    } catch (err) {
        console.error("Library SEO Task Failed:", err.message);
        return { status: 'error' };
    }
}

// --- MAIN HANDLER ---
module.exports = async (req, res) => {
    const authHeader = req.headers.authorization;
    if (process.env.VERCEL_ENV === 'production' && authHeader !== `Bearer ${CRON_SECRET}`) {
       return res.status(401).json({ message: 'Unauthorized' });
    }
    
    try {
        console.log("--- MAIN HANDLER STARTED ---");
        const results = await Promise.allSettled([
            sendAbandonedBuildReport(), 
            runDataAudit(),
            runOversellAudit(),
            triggerVendorWatcher(),
            triggerProject321Watcher(),   // runs in parallel with the main Watcher call, each in its own function on the dashboard
            triggerBoxWatcher(),
            updateLibrarySEO() // Added SEO Task here
        ]);
        
        console.log("All daily tasks finished.", results);
        
        results.forEach((result, index) => { 
            const taskNames = ['Abandoned Report', 'Data Audit', 'Oversell Audit', 'Vendor Watcher Trigger', 'Project321 Watcher Trigger', 'BOX Watcher Trigger', 'Library SEO'];
            if (result.status === 'rejected') {
                console.error(`Task "${taskNames[index]}" failed:`, result.reason); 
            }
        });

        return res.status(200).json({ message: 'All daily tasks executed.', results });
    } catch (error) {
        console.error('A critical error occurred:', error);
        return res.status(500).json({ message: 'Internal Server Error' });
    }
};
