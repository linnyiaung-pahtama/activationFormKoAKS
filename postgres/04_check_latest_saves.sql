-- =============================================================================
-- Check that the app saved data correctly.
-- Run right after pressing "Submit Survey" in the app:
--   psql -d pls -f postgres/04_check_latest_saves.sql
-- Every "CHECK" row should say OK.
-- =============================================================================

-- 1. The 5 most recent visits (your new one should be on top)
SELECT id, invoice_no, activation_date, created_at, seller_username,
       retailer_store_name, wholesale_store_name, township,
       CASE WHEN sales_status THEN 'Sale' ELSE 'No sale' END AS sale,
       total_paid_qty, total_foc_qty, grand_total_mmk
FROM public.noodle_activations
ORDER BY created_at DESC
LIMIT 5;

-- 2. Product lines of the newest visit (made automatically by the trigger)
WITH latest AS (SELECT id FROM public.noodle_activations ORDER BY created_at DESC LIMIT 1)
SELECT sku_code, sku_name, unit_price, paid_qty, foc_qty, total_qty, line_total_mmk
FROM public.noodle_activation_sku_details
WHERE activation_id = (SELECT id FROM latest)
ORDER BY sku_code;

-- 3. Automatic checks on the newest visit
WITH a AS (SELECT * FROM public.noodle_activations ORDER BY created_at DESC LIMIT 1),
d AS (
    SELECT COUNT(*) AS n, COALESCE(SUM(line_total_mmk), 0) AS total,
           COALESCE(SUM(paid_qty), 0) AS paid, COALESCE(SUM(foc_qty), 0) AS foc
    FROM public.noodle_activation_sku_details WHERE activation_id = (SELECT id FROM a)
)
SELECT check_name, result FROM (
    SELECT 1 AS n, 'Has SKU detail rows' AS check_name,
           CASE WHEN d.n > 0 THEN 'OK' ELSE 'PROBLEM: no detail rows' END AS result FROM d
    UNION ALL
    SELECT 2, 'Grand total = sum of product lines',
           CASE WHEN NOT a.sales_status OR a.grand_total_mmk = d.total THEN 'OK' ELSE 'PROBLEM: totals differ' END FROM a, d
    UNION ALL
    SELECT 3, 'Paid qty = sum of product lines',
           CASE WHEN a.total_paid_qty = d.paid THEN 'OK' ELSE 'PROBLEM: paid qty differs' END FROM a, d
    UNION ALL
    SELECT 4, 'FOC qty = sum of product lines',
           CASE WHEN a.total_foc_qty = d.foc THEN 'OK' ELSE 'PROBLEM: FOC qty differs' END FROM a, d
    UNION ALL
    SELECT 5, 'Backup copy saved in user_locations',
           CASE WHEN EXISTS (SELECT 1 FROM public.user_locations l WHERE l.id = a.id) THEN 'OK' ELSE 'PROBLEM: no backup copy' END FROM a
    UNION ALL
    SELECT 6, 'Myanmar text not broken (no ? marks)',
           CASE WHEN a.retailer_store_name || a.wholesale_store_name || a.full_address NOT LIKE '%??%'
                THEN 'OK' ELSE 'PROBLEM: text shows ??' END FROM a
) x ORDER BY n;

-- 4. Whole-database health checks (should all be 0)
SELECT
    (SELECT COUNT(*) FROM public.noodle_activations a
      WHERE NOT EXISTS (SELECT 1 FROM public.noodle_activation_sku_details d WHERE d.activation_id = a.id))
        AS visits_without_detail_rows,
    (SELECT COUNT(*) FROM public.noodle_activations a
      WHERE a.sales_status AND a.grand_total_mmk <>
            (SELECT COALESCE(SUM(line_total_mmk), 0) FROM public.noodle_activation_sku_details d WHERE d.activation_id = a.id))
        AS sales_with_wrong_total,
    (SELECT COUNT(*) FROM public.user_locations l
      WHERE l.id LIKE 'act-%' AND NOT EXISTS (SELECT 1 FROM public.noodle_activations a WHERE a.id = l.id))
        AS visits_only_in_backup,
    (SELECT COUNT(*) FROM (SELECT invoice_no FROM public.noodle_activations GROUP BY invoice_no HAVING COUNT(*) > 1) d)
        AS duplicate_invoice_numbers;

-- 5. Totals (compare with the admin dashboard: Total Activations / Total Net Revenue)
SELECT COUNT(*) AS total_activations,
       SUM(grand_total_mmk) AS total_mmk,
       SUM(total_paid_qty) AS total_paid_packs,
       SUM(total_foc_qty) AS total_foc_packs
FROM public.noodle_activations;
