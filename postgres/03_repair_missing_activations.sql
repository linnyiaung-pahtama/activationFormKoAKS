-- =============================================================================
-- Repair: sales visits that exist only in user_locations (the app's backup copy)
-- but are missing from noodle_activations.
--
-- The app's dashboard merges both tables, so it shows these visits, but the
-- itemized/Excel export (built from noodle_activations) does not.
--
-- What it does: rebuilds each missing activation from user_locations.payload
-- (the full record the phone saved) and inserts it. The trigger then creates
-- its SKU detail rows. Only inserts; never changes or deletes existing rows.
-- Safe to run again (inserts nothing the second time).
--
--   psql -d pls -f postgres/03_repair_missing_activations.sql
--
-- Undo: DELETE FROM public.noodle_activations WHERE id IN (<ids printed below>);
-- =============================================================================
BEGIN;

WITH missing AS (
    SELECT l.id, l.payload -> 'activation' AS a
    FROM public.user_locations AS l
    WHERE l.id LIKE 'act-%'
      AND jsonb_typeof(l.payload -> 'activation') = 'object'
      AND l.payload -> 'activation' ->> 'id' = l.id
      AND NOT EXISTS (SELECT 1 FROM public.noodle_activations AS n WHERE n.id = l.id)
),
rec AS (
    SELECT m.id, m.a,
           CASE WHEN jsonb_typeof(m.a -> 'items') = 'array' THEN m.a -> 'items' ELSE '[]'::jsonb END AS items
    FROM missing AS m
    WHERE m.a ->> 'sellerUsername' IS NOT NULL
      AND m.a ->> 'invoiceNo' IS NOT NULL
      AND m.a ->> 'activationDate' IS NOT NULL
),
sku AS (
    SELECT r.id,
           i ->> 'skuId'                                  AS sku_id,
           NULLIF(i ->> 'quantity', '')::numeric::int     AS qty,
           NULLIF(i ->> 'unitPrice', '')::numeric(12,2)   AS price,
           NULLIF(i ->> 'focQuantity', '')::numeric::int  AS foc
    FROM rec r
    CROSS JOIN LATERAL jsonb_array_elements(r.items) AS i
),
restored AS (
    INSERT INTO public.noodle_activations (
        id, invoice_no, activation_date, created_at, branch, wholesale_store_name, pg_cover,
        retailer_store_name, outlet_type, phone_number, address_no, address_street, address_ward,
        township, full_address, sales_status, pricing_mode, covered_status, non_covered_reason,
        seller_username, seller_name, route_code, supervisor_username, manager_username, region_scope,
        items,
        chicken_sichat_qty, chicken_sichat_price, chicken_sichat_foc,
        coconut_qty, coconut_price, coconut_foc,
        tom_yum_qty, tom_yum_price, tom_yum_foc,
        total_paid_qty, total_foc_qty, grand_total_mmk, remarks
    )
    SELECT
        r.id, r.a ->> 'invoiceNo', (r.a ->> 'activationDate')::date,
        COALESCE((r.a ->> 'createdAt')::timestamptz, NOW()), COALESCE(r.a ->> 'branch', 'Yangon'),
        COALESCE(r.a ->> 'wholesaleStoreName', ''),
        COALESCE(r.a ->> 'pgCover', CASE WHEN (r.a ->> 'salesStatus')::boolean THEN 'Yes' ELSE 'No' END),
        COALESCE(r.a ->> 'retailerStoreName', ''), COALESCE(r.a ->> 'outletType', 'Grocery'),
        COALESCE(r.a ->> 'phoneNumber', ''),
        COALESCE(r.a ->> 'addressNo', ''), COALESCE(r.a ->> 'addressStreet', ''), COALESCE(r.a ->> 'addressWard', ''),
        COALESCE(r.a ->> 'township', ''), COALESCE(r.a ->> 'fullAddress', ''),
        COALESCE((r.a ->> 'salesStatus')::boolean, FALSE),
        CASE WHEN r.a ->> 'pricingMode' = 'manual_wholesale' THEN 'manual_wholesale' ELSE 'company_ldp' END,
        COALESCE((r.a ->> 'coveredStatus')::boolean, (r.a ->> 'salesStatus')::boolean, FALSE),
        NULLIF(r.a ->> 'nonCoveredReason', ''),
        r.a ->> 'sellerUsername', COALESCE(r.a ->> 'sellerName', r.a ->> 'sellerUsername'),
        COALESCE(r.a ->> 'routeCode', ''),
        COALESCE(r.a ->> 'supervisorUsername', ''), COALESCE(r.a ->> 'managerUsername', ''),
        COALESCE(r.a ->> 'regionScope', ''),
        r.items,
        COALESCE(cs.qty, 0), COALESCE(cs.price, 735), COALESCE(cs.foc, 0),
        COALESCE(cc.qty, 0), COALESCE(cc.price, 870), COALESCE(cc.foc, 0),
        COALESCE(ty.qty, 0), COALESCE(ty.price, 810), COALESCE(ty.foc, 0),
        COALESCE((r.a ->> 'totalPaidQty')::numeric::int, 0),
        COALESCE((r.a ->> 'totalFocQty')::numeric::int, 0),
        COALESCE((r.a ->> 'grandTotalMmk')::numeric, 0),
        NULLIF(r.a ->> 'remarks', '')
    FROM rec AS r
    LEFT JOIN LATERAL (SELECT qty, price, foc FROM sku WHERE sku.id = r.id AND sku.sku_id = 'chicken_sichat_52g' LIMIT 1) cs ON TRUE
    LEFT JOIN LATERAL (SELECT qty, price, foc FROM sku WHERE sku.id = r.id AND sku.sku_id = 'coconut_55g' LIMIT 1) cc ON TRUE
    LEFT JOIN LATERAL (SELECT qty, price, foc FROM sku WHERE sku.id = r.id AND sku.sku_id = 'tom_yum_55g' LIMIT 1) ty ON TRUE
    RETURNING id, invoice_no, seller_username, activation_date, grand_total_mmk
)
SELECT * FROM restored ORDER BY activation_date;

COMMIT;
