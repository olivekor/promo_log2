// Replace with your Google Cloud Project ID used for BigQuery billing/execution
const PROJECT_ID = 'dhub-glovo';

/**
 * Funkcja uruchamiająca wszystkie zapytania po kolei
 */
function runAllQueries() {
  Logger.log('--- STARTING ALL QUERIES ---');

  runQuery_BC();
  runQuery_weekly();
  runQuery_BC_YoY();
  runQuery_Regions_monthly();
  runQuery_BC_YTD_YoY();
  runQuery_Regions_weekly();
  runQuery_Regions_YoY();

  Logger.log('--- ALL QUERIES COMPLETED ---');
}

// ============================================================================
// 1. ZAKŁADKA: BC
// ============================================================================
function runQuery_BC() {
  const queryBC = `
    -- ============================================================================
    -- BC WBR - MONTHLY QUERY (HYBRID LOGIC + v3 + p_creation_date)
    -- ============================================================================

    WITH date_filter AS (
        SELECT
            DATE_SUB(CURRENT_DATE(), INTERVAL 14 MONTH) AS min_date,
            DATE(DATE_TRUNC(CURRENT_DATE(), MONTH)) AS current_month_start
    ),

    store_name_mapping AS (
        SELECT
            store_name,
            CASE
                WHEN store_name IN ("McDonald's", 'McDonalds')                                  THEN "McDonald's"
                WHEN store_name = 'KFC'                                                         THEN 'KFC'
                WHEN store_name IN ('Zahir Kebab', 'Zahid Kebab', 'Noor Kebab',
                                    'Ryżowa Buła', 'Rollo Pizza Express')                         THEN 'Zahir Kebab'
                WHEN store_name IN ('Pasibus', 'Pasibus Galeria Arkadia')                         THEN 'Pasibus'
                WHEN store_name IN ('Pizza Hut', 'Zapiekarony od Pizza Hut')                      THEN 'Pizza Hut'
                WHEN store_name LIKE 'Domino%Pizza%'                                              THEN "Domino's Pizza"
                WHEN store_name LIKE '%Burger King%'                                              THEN 'Burger King'
                WHEN store_name IN ('MAX Premium Burgers', 'Zielone Menu z MAX')                  THEN 'MAX Premium Burgers'
                ELSE NULL
            END AS normalized_store_name
        FROM (
            SELECT DISTINCT store_name
            FROM \`fulfillment-dwh-production.curated_data_shared_glovo.order_descriptors__order_descriptors_v3\`
            WHERE order_country_code = 'PL' AND order_vertical = 'Food'
              AND DATE(p_creation_date) >= DATE_SUB(CURRENT_DATE(), INTERVAL 14 MONTH)
        )
    ),

    orders AS (
        SELECT
            o.store_name,
            seg.email,
            CASE
                WHEN o.store_name = 'Pasibus' THEN 'Big Chain'
                ELSE map.team
            END AS team,
            DATE(DATE_TRUNC(DATE(o.p_creation_date), MONTH)) AS month,
            SUM(o.order_total_purchase_eur) AS total_purchase,
            COUNT(DISTINCT o.order_id) AS orders,
            SUM(o.order_total_purchase_eur)/NULLIF(COUNT(DISTINCT o.order_id), 0) AS AOV
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.order_descriptors__order_descriptors_v3\` o
        LEFT JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.exported__partner_segmentation_daily_partner_segmentation\` seg
            ON seg.store_id = o.store_id AND seg.p_end_date IS NULL
        LEFT JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.pl_mapping_table__mapping_pl_v2\` map
            ON map.mapping_email = seg.email
        CROSS JOIN date_filter
        WHERE o.order_final_status = 'DeliveredStatus'
          AND o.order_vertical = 'Food'
          AND o.order_country_code = 'PL'
          AND DATE(o.p_creation_date) >= date_filter.min_date
        GROUP BY 1, 2, 3, 4
    ),

    gmv AS (
        SELECT
            financial_order_metrics.store_name,
            DATE(DATE_TRUNC(pnl_order_level.order_started_local_at, MONTH)) AS month,
            COALESCE(SUM(pnl_order_level.dhegmv_eur), 0) AS dhegmv
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.financial_reports_pnl__pnl_order_level\` AS pnl_order_level
        CROSS JOIN date_filter
        INNER JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.financial_metrics__financial_order_metrics\` AS financial_order_metrics
            ON pnl_order_level.order_id = financial_order_metrics.order_id
            AND DATE(pnl_order_level.p_creation_date) = financial_order_metrics.p_creation_date
        WHERE DATE(pnl_order_level.p_creation_date) >= date_filter.min_date
          AND pnl_order_level.order_country_code = 'PL'
          AND pnl_order_level.order_vertical = 'Food'
          AND financial_order_metrics.order_final_status = 'DeliveredStatus'
        GROUP BY 1, 2
    ),

    ads AS (
        SELECT
            store_name,
            DATE(DATE_TRUNC(p_report_date, MONTH)) AS month,
            COALESCE(SUM(partner_ads_sale_order_items.amount_eur), 0) AS revenue
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.ads_revenue__partner_ads_sale_order_items\` AS partner_ads_sale_order_items
        CROSS JOIN date_filter
        WHERE DATE(p_report_date) >= date_filter.min_date
          AND partner_ads_sale_order_items.action IN ('Credit Note', 'Invoice')
          AND partner_ads_sale_order_items.country_code = 'PL'
          AND (partner_ads_sale_order_items.store_vertical IS NULL OR partner_ads_sale_order_items.store_vertical = 'Food')
          AND partner_ads_sale_order_items.opportunity_status = 'Closed Won'
        GROUP BY 1, 2
    ),

    ops AS (
        SELECT
            store_name,
            DATE(DATE_TRUNC(TIMESTAMP(a.p_created_date), MONTH)) AS month,
            COUNT(CASE WHEN a.is_cancelled_due_to_partner OR a.is_cancelled_store_closed_after_order_creation THEN 1 END) as sum_cancelled,
            COUNT(DISTINCT a.order_id) as total_ops_orders
        FROM \`fulfillment-dwh-production\`.\`curated_data_shared_glovo\`.\`vendor_northstar_metrics_order_level_join__order_level_northstar_metrics_join\` AS a
        CROSS JOIN date_filter
        WHERE a.country_code = 'PL'
          AND DATE(a.p_created_date) >= date_filter.min_date
          AND a.region IS NOT NULL
        GROUP BY 1, 2
    ),

    promki AS (
        SELECT
            DATE(DATE_TRUNC(TIMESTAMP(p_creation_date), MONTH)) AS month,
            store_name,
            COALESCE(SUM(promos_okr_tracker.total_promotool_discounts_partner_funded), 0) AS total_discounts_partner_funded
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.promos_okr__promos_okr_tracker_v2\` AS promos_okr_tracker
        CROSS JOIN date_filter
        WHERE promos_okr_tracker.country_code = 'PL'
          AND promos_okr_tracker.vertical = 'Food'
          AND DATE(p_creation_date) >= date_filter.min_date
        GROUP BY 1, 2
    ),

    base_data AS (
        SELECT
            a.store_name,
            m.normalized_store_name,
            a.email,
            a.team,
            a.month,
            a.total_purchase,
            a.orders,
            a.AOV,
            b.dhegmv,
            c.revenue AS ads_revenue,
            e.sum_cancelled,
            e.total_ops_orders,
            p.total_discounts_partner_funded
        FROM orders a
        LEFT JOIN store_name_mapping m ON a.store_name = m.store_name
        LEFT JOIN gmv b    ON a.store_name = b.store_name AND a.month = b.month
        LEFT JOIN ads c    ON a.store_name = c.store_name AND a.month = c.month
        LEFT JOIN ops e    ON a.store_name = e.store_name AND a.month = e.month
        LEFT JOIN promki p ON a.store_name = p.store_name AND a.month = p.month
    ),

    combined_results AS (

        -- SEKCJA 1: 8 kluczowych partnerów (NOWA logika)
        SELECT
            normalized_store_name AS store_name,
            'aggregated@glovo.com' AS email,
            'Big Chain' AS team,
            month,
            SUM(total_purchase) AS total_purchase,
            SUM(orders) AS orders,
            SUM(total_purchase) / NULLIF(SUM(orders), 0) AS AOV,
            SUM(dhegmv) AS dhegmv,
            SUM(ads_revenue) AS ads_revenue,
            COALESCE(SUM(sum_cancelled) / NULLIF(SUM(total_ops_orders), 0), 0) AS cdtp,
            SUM(total_discounts_partner_funded) AS total_discounts_partner_funded
        FROM base_data
        WHERE normalized_store_name IS NOT NULL
        GROUP BY normalized_store_name, month

        UNION ALL

        -- SEKCJA 2: Pozostałe story (STARA logika)
        SELECT
            store_name,
            email,
            team,
            month,
            total_purchase,
            orders,
            AOV,
            dhegmv,
            ads_revenue,
            COALESCE(sum_cancelled / NULLIF(total_ops_orders, 0), 0) AS cdtp,
            total_discounts_partner_funded
        FROM base_data
        WHERE team = 'Big Chain'
          AND normalized_store_name IS NULL

        UNION ALL

        -- SEKCJA 3: TOTAL BIG CHAINS (bez duplikatów)
        SELECT
            'TOTAL BIG CHAINS' AS store_name,
            'aggregated@glovo.com' AS email,
            'Big Chain' AS team,
            month,
            SUM(total_purchase) AS total_purchase,
            SUM(orders) AS orders,
            SUM(total_purchase) / NULLIF(SUM(orders), 0) AS AOV,
            SUM(dhegmv) AS dhegmv,
            SUM(ads_revenue) AS ads_revenue,
            COALESCE(SUM(sum_cancelled) / NULLIF(SUM(total_ops_orders), 0), 0) AS cdtp,
            SUM(total_discounts_partner_funded) AS total_discounts_partner_funded
        FROM base_data
        WHERE normalized_store_name IS NOT NULL
           OR (team = 'Big Chain' AND normalized_store_name IS NULL)
        GROUP BY month

        UNION ALL

        -- SEKCJA 4: TOTAL PL (wszystkie story Food w PL)
        SELECT
            'TOTAL PL' AS store_name,
            'aggregated@glovo.com' AS email,
            'PL' AS team,
            month,
            SUM(total_purchase) AS total_purchase,
            SUM(orders) AS orders,
            SUM(total_purchase) / NULLIF(SUM(orders), 0) AS AOV,
            SUM(dhegmv) AS dhegmv,
            SUM(ads_revenue) AS ads_revenue,
            COALESCE(SUM(sum_cancelled) / NULLIF(SUM(total_ops_orders), 0), 0) AS cdtp,
            SUM(total_discounts_partner_funded) AS total_discounts_partner_funded
        FROM base_data
        GROUP BY month
    ),

    final_ranking AS (
        SELECT
            *,
            DENSE_RANK() OVER (ORDER BY month DESC) AS month_rank
        FROM combined_results
        CROSS JOIN date_filter
        WHERE month < date_filter.current_month_start
    )

    SELECT
        * EXCEPT(month_rank, min_date, current_month_start)
    FROM final_ranking
    WHERE month_rank <= 4
    ORDER BY month DESC, store_name;
  `;

  Logger.log('Starting Query for sheet: BC...');
  runQueryAndOutputToSheet(queryBC, 'BC', PROJECT_ID);
  Logger.log('Sheet BC updated successfully!');
}

// ============================================================================
// 2. ZAKŁADKA: weekly
// ============================================================================
function runQuery_weekly() {
  const queryWeekly = `
    -- ============================================================================
    -- BC WBR - WEEKLY QUERY (HYBRID LOGIC + v3 + p_creation_date)
    -- ============================================================================

    WITH date_filter AS (
        SELECT
            DATE_SUB(CURRENT_DATE(), INTERVAL 7 WEEK) AS min_date,
            DATE(DATE_TRUNC(CURRENT_DATE(), WEEK(MONDAY))) AS current_week_start
    ),

    store_name_mapping AS (
        SELECT
            store_name,
            CASE
                WHEN store_name IN ("McDonald's", 'McDonalds')                                  THEN "McDonald's"
                WHEN store_name = 'KFC'                                                         THEN 'KFC'
                WHEN store_name IN ('Zahir Kebab', 'Zahid Kebab', 'Noor Kebab',
                                    'Ryżowa Buła', 'Rollo Pizza Express')                         THEN 'Zahir Kebab'
                WHEN store_name IN ('Pasibus', 'Pasibus Galeria Arkadia')                         THEN 'Pasibus'
                WHEN store_name IN ('Pizza Hut', 'Zapiekarony od Pizza Hut')                      THEN 'Pizza Hut'
                WHEN store_name LIKE 'Domino%Pizza%'                                              THEN "Domino's Pizza"
                WHEN store_name LIKE '%Burger King%'                                              THEN 'Burger King'
                WHEN store_name IN ('MAX Premium Burgers', 'Zielone Menu z MAX')                  THEN 'MAX Premium Burgers'
                ELSE NULL
            END AS normalized_store_name
        FROM (
            SELECT DISTINCT store_name
            FROM \`fulfillment-dwh-production.curated_data_shared_glovo.order_descriptors__order_descriptors_v3\`
            WHERE order_country_code = 'PL' AND order_vertical = 'Food'
              AND DATE(p_creation_date) >= DATE_SUB(CURRENT_DATE(), INTERVAL 7 WEEK)
        )
    ),

    orders AS (
        SELECT
            o.store_name,
            seg.email,
            CASE
                WHEN o.store_name = 'Pasibus' THEN 'Big Chain'
                ELSE map.team
            END AS team,
            DATE(DATE_TRUNC(DATE(o.p_creation_date), WEEK(MONDAY))) AS week,
            SUM(o.order_total_purchase_eur) AS total_purchase,
            COUNT(DISTINCT o.order_id) AS orders,
            SUM(o.order_total_purchase_eur)/NULLIF(COUNT(DISTINCT o.order_id), 0) AS AOV
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.order_descriptors__order_descriptors_v3\` o
        LEFT JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.exported__partner_segmentation_daily_partner_segmentation\` seg
            ON seg.store_id = o.store_id AND seg.p_end_date IS NULL
        LEFT JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.pl_mapping_table__mapping_pl_v2\` map
            ON map.mapping_email = seg.email
        CROSS JOIN date_filter
        WHERE o.order_final_status = 'DeliveredStatus'
          AND o.order_vertical = 'Food'
          AND o.order_country_code = 'PL'
          AND DATE(o.p_creation_date) >= date_filter.min_date
        GROUP BY 1, 2, 3, 4
    ),

    gmv AS (
        SELECT
            financial_order_metrics.store_name,
            DATE(DATE_TRUNC(pnl_order_level.order_started_local_at, WEEK(MONDAY))) AS week,
            COALESCE(SUM(pnl_order_level.dhegmv_eur), 0) AS dhegmv
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.financial_reports_pnl__pnl_order_level\` AS pnl_order_level
        CROSS JOIN date_filter
        INNER JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.financial_metrics__financial_order_metrics\` AS financial_order_metrics
            ON pnl_order_level.order_id = financial_order_metrics.order_id
            AND DATE(pnl_order_level.p_creation_date) = financial_order_metrics.p_creation_date
        WHERE DATE(pnl_order_level.p_creation_date) >= date_filter.min_date
          AND pnl_order_level.order_country_code = 'PL'
          AND pnl_order_level.order_vertical = 'Food'
          AND financial_order_metrics.order_final_status = 'DeliveredStatus'
        GROUP BY 1, 2
    ),

    ads AS (
        SELECT
            store_name,
            DATE(DATE_TRUNC(p_report_date, WEEK(MONDAY))) AS week,
            COALESCE(SUM(partner_ads_sale_order_items.amount_eur), 0) AS revenue
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.ads_revenue__partner_ads_sale_order_items\` AS partner_ads_sale_order_items
        CROSS JOIN date_filter
        WHERE DATE(p_report_date) >= date_filter.min_date
          AND partner_ads_sale_order_items.action IN ('Credit Note', 'Invoice')
          AND partner_ads_sale_order_items.country_code = 'PL'
          AND (partner_ads_sale_order_items.store_vertical IS NULL OR partner_ads_sale_order_items.store_vertical = 'Food')
          AND partner_ads_sale_order_items.opportunity_status = 'Closed Won'
        GROUP BY 1, 2
    ),

    ops AS (
        SELECT
            store_name,
            DATE(DATE_TRUNC(TIMESTAMP(a.p_created_date), WEEK(MONDAY))) AS week,
            COUNT(CASE WHEN a.is_cancelled_due_to_partner OR a.is_cancelled_store_closed_after_order_creation THEN 1 END) as sum_cancelled,
            COUNT(DISTINCT a.order_id) as total_ops_orders
        FROM \`fulfillment-dwh-production\`.\`curated_data_shared_glovo\`.\`vendor_northstar_metrics_order_level_join__order_level_northstar_metrics_join\` AS a
        CROSS JOIN date_filter
        WHERE a.country_code = 'PL'
          AND DATE(a.p_created_date) >= date_filter.min_date
          AND a.region IS NOT NULL
        GROUP BY 1, 2
    ),

    promki AS (
        SELECT
            DATE(DATE_TRUNC(TIMESTAMP(p_creation_date), WEEK(MONDAY))) AS week,
            store_name,
            COALESCE(SUM(promos_okr_tracker.total_promotool_discounts_partner_funded), 0) AS total_discounts_partner_funded
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.promos_okr__promos_okr_tracker_v2\` AS promos_okr_tracker
        CROSS JOIN date_filter
        WHERE promos_okr_tracker.country_code = 'PL'
          AND promos_okr_tracker.vertical = 'Food'
          AND DATE(p_creation_date) >= date_filter.min_date
        GROUP BY 1, 2
    ),

    base_data AS (
        SELECT
            a.store_name,
            m.normalized_store_name,
            a.email,
            a.team,
            a.week,
            a.total_purchase,
            a.orders,
            a.AOV,
            b.dhegmv,
            c.revenue AS ads_revenue,
            e.sum_cancelled,
            e.total_ops_orders,
            p.total_discounts_partner_funded
        FROM orders a
        LEFT JOIN store_name_mapping m ON a.store_name = m.store_name
        LEFT JOIN gmv b    ON a.store_name = b.store_name AND a.week = b.week
        LEFT JOIN ads c    ON a.store_name = c.store_name AND a.week = c.week
        LEFT JOIN ops e    ON a.store_name = e.store_name AND a.week = e.week
        LEFT JOIN promki p ON a.store_name = p.store_name AND a.week = p.week
    ),

    combined_results AS (

        -- SEKCJA 1: 8 kluczowych partnerów (NOWA logika)
        SELECT
            normalized_store_name AS store_name,
            'aggregated@glovo.com' AS email,
            'Big Chain' AS team,
            week,
            SUM(total_purchase) AS total_purchase,
            SUM(orders) AS orders,
            SUM(total_purchase) / NULLIF(SUM(orders), 0) AS AOV,
            SUM(dhegmv) AS dhegmv,
            SUM(ads_revenue) AS ads_revenue,
            COALESCE(SUM(sum_cancelled) / NULLIF(SUM(total_ops_orders), 0), 0) AS cdtp,
            SUM(total_discounts_partner_funded) AS total_discounts_partner_funded
        FROM base_data
        WHERE normalized_store_name IS NOT NULL
        GROUP BY normalized_store_name, week

        UNION ALL

        -- SEKCJA 2: Pozostałe story (STARA logika)
        SELECT
            store_name,
            email,
            team,
            week,
            total_purchase,
            orders,
            AOV,
            dhegmv,
            ads_revenue,
            COALESCE(sum_cancelled / NULLIF(total_ops_orders, 0), 0) AS cdtp,
            total_discounts_partner_funded
        FROM base_data
        WHERE team = 'Big Chain'
          AND normalized_store_name IS NULL

        UNION ALL

        -- SEKCJA 3: TOTAL BIG CHAINS (bez duplikatów)
        SELECT
            'TOTAL BIG CHAINS' AS store_name,
            'aggregated@glovo.com' AS email,
            'Big Chain' AS team,
            week,
            SUM(total_purchase) AS total_purchase,
            SUM(orders) AS orders,
            SUM(total_purchase) / NULLIF(SUM(orders), 0) AS AOV,
            SUM(dhegmv) AS dhegmv,
            SUM(ads_revenue) AS ads_revenue,
            COALESCE(SUM(sum_cancelled) / NULLIF(SUM(total_ops_orders), 0), 0) AS cdtp,
            SUM(total_discounts_partner_funded) AS total_discounts_partner_funded
        FROM base_data
        WHERE normalized_store_name IS NOT NULL
           OR (team = 'Big Chain' AND normalized_store_name IS NULL)
        GROUP BY week

        UNION ALL

        -- SEKCJA 4: TOTAL PL (wszystkie story Food w PL)
        SELECT
            'TOTAL PL' AS store_name,
            'aggregated@glovo.com' AS email,
            'PL' AS team,
            week,
            SUM(total_purchase) AS total_purchase,
            SUM(orders) AS orders,
            SUM(total_purchase) / NULLIF(SUM(orders), 0) AS AOV,
            SUM(dhegmv) AS dhegmv,
            SUM(ads_revenue) AS ads_revenue,
            COALESCE(SUM(sum_cancelled) / NULLIF(SUM(total_ops_orders), 0), 0) AS cdtp,
            SUM(total_discounts_partner_funded) AS total_discounts_partner_funded
        FROM base_data
        GROUP BY week
    ),

    final_ranking AS (
        SELECT
            *,
            DENSE_RANK() OVER (ORDER BY week DESC) AS week_rank
        FROM combined_results
        CROSS JOIN date_filter
        WHERE week < date_filter.current_week_start
    )

    SELECT
        * EXCEPT(week_rank, min_date, current_week_start)
    FROM final_ranking
    WHERE week_rank <= 4
    ORDER BY week DESC, store_name;
  `;

  Logger.log('Starting Query for sheet: weekly...');
  runQueryAndOutputToSheet(queryWeekly, 'weekly', PROJECT_ID);
  Logger.log('Sheet weekly updated successfully!');
}

// ============================================================================
// 3. ZAKŁADKA: BC YoY (OPTIMIZED)
// ============================================================================
function runQuery_BC_YoY() {
  const queryBCYoY = `
    -- ============================================================================
    -- BC WBR - WEEKLY YoY QUERY (OPTIMIZED)
    -- Zakres: 4 pełne tygodnie sprzed 52 tygodni, stałe daty => partition pruning
    -- ============================================================================

    WITH orders_agg AS (
        SELECT
            o.store_id,
            o.store_name,
            DATE_TRUNC(DATE(o.p_creation_date), WEEK(MONDAY)) AS week,
            SUM(o.order_total_purchase_eur) AS total_purchase,
            COUNT(DISTINCT o.order_id) AS orders
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.order_descriptors__order_descriptors_v3\` o
        WHERE o.order_final_status = 'DeliveredStatus'
          AND o.order_vertical = 'Food'
          AND o.order_country_code = 'PL'
          AND DATE(o.p_creation_date) >= DATE_SUB(DATE_TRUNC(CURRENT_DATE(), WEEK(MONDAY)), INTERVAL 56 WEEK)
          AND DATE(o.p_creation_date) <  DATE_SUB(DATE_TRUNC(CURRENT_DATE(), WEEK(MONDAY)), INTERVAL 52 WEEK)
        GROUP BY 1, 2, 3
    ),

    orders AS (
        SELECT
            o.store_name,
            seg.email,
            CASE WHEN o.store_name = 'Pasibus' THEN 'Big Chain' ELSE map.team END AS team,
            o.week,
            SUM(o.total_purchase) AS total_purchase,
            SUM(o.orders) AS orders
        FROM orders_agg o
        LEFT JOIN (
            SELECT store_id, email
            FROM \`fulfillment-dwh-production.curated_data_shared_glovo.exported__partner_segmentation_daily_partner_segmentation\`
            WHERE p_end_date IS NULL
        ) seg ON seg.store_id = o.store_id
        LEFT JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.pl_mapping_table__mapping_pl_v2\` map
            ON map.mapping_email = seg.email
        GROUP BY 1, 2, 3, 4
    ),

    gmv AS (
        SELECT
            f.store_name,
            DATE(DATE_TRUNC(p.order_started_local_at, WEEK(MONDAY))) AS week,
            COALESCE(SUM(p.dhegmv_eur), 0) AS dhegmv
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.financial_reports_pnl__pnl_order_level\` p
        INNER JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.financial_metrics__financial_order_metrics\` f
            ON p.order_id = f.order_id
            AND DATE(p.p_creation_date) = f.p_creation_date
        WHERE DATE(p.p_creation_date) >= DATE_SUB(DATE_TRUNC(CURRENT_DATE(), WEEK(MONDAY)), INTERVAL 393 DAY)
          AND DATE(p.p_creation_date) <= DATE_SUB(DATE_TRUNC(CURRENT_DATE(), WEEK(MONDAY)), INTERVAL 364 DAY)
          AND f.p_creation_date >= DATE_SUB(DATE_TRUNC(CURRENT_DATE(), WEEK(MONDAY)), INTERVAL 393 DAY)
          AND f.p_creation_date <= DATE_SUB(DATE_TRUNC(CURRENT_DATE(), WEEK(MONDAY)), INTERVAL 364 DAY)
          AND p.order_country_code = 'PL'
          AND p.order_vertical = 'Food'
          AND f.order_final_status = 'DeliveredStatus'
        GROUP BY 1, 2
    ),

    ads AS (
        SELECT
            store_name,
            DATE_TRUNC(DATE(p_report_date), WEEK(MONDAY)) AS week,
            COALESCE(SUM(amount_eur), 0) AS revenue
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.ads_revenue__partner_ads_sale_order_items\`
        WHERE DATE(p_report_date) >= DATE_SUB(DATE_TRUNC(CURRENT_DATE(), WEEK(MONDAY)), INTERVAL 56 WEEK)
          AND DATE(p_report_date) <  DATE_SUB(DATE_TRUNC(CURRENT_DATE(), WEEK(MONDAY)), INTERVAL 52 WEEK)
          AND action IN ('Credit Note', 'Invoice')
          AND country_code = 'PL'
          AND (store_vertical IS NULL OR store_vertical = 'Food')
          AND opportunity_status = 'Closed Won'
        GROUP BY 1, 2
    ),

    ops AS (
        SELECT
            store_name,
            DATE_TRUNC(DATE(p_created_date), WEEK(MONDAY)) AS week,
            COUNTIF(is_cancelled_due_to_partner OR is_cancelled_store_closed_after_order_creation) AS sum_cancelled,
            COUNT(DISTINCT order_id) AS total_ops_orders
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.vendor_northstar_metrics_order_level_join__order_level_northstar_metrics_join\`
        WHERE country_code = 'PL'
          AND DATE(p_created_date) >= DATE_SUB(DATE_TRUNC(CURRENT_DATE(), WEEK(MONDAY)), INTERVAL 56 WEEK)
          AND DATE(p_created_date) <  DATE_SUB(DATE_TRUNC(CURRENT_DATE(), WEEK(MONDAY)), INTERVAL 52 WEEK)
          AND region IS NOT NULL
        GROUP BY 1, 2
    ),

    promki AS (
        SELECT
            store_name,
            DATE_TRUNC(DATE(p_creation_date), WEEK(MONDAY)) AS week,
            COALESCE(SUM(total_promotool_discounts_partner_funded), 0) AS total_discounts_partner_funded
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.promos_okr__promos_okr_tracker_v2\`
        WHERE country_code = 'PL'
          AND vertical = 'Food'
          AND DATE(p_creation_date) >= DATE_SUB(DATE_TRUNC(CURRENT_DATE(), WEEK(MONDAY)), INTERVAL 56 WEEK)
          AND DATE(p_creation_date) <  DATE_SUB(DATE_TRUNC(CURRENT_DATE(), WEEK(MONDAY)), INTERVAL 52 WEEK)
        GROUP BY 1, 2
    ),

    base_data AS (
        SELECT
            a.store_name,
            CASE
                WHEN a.store_name IN ("McDonald's", 'McDonalds')                                THEN "McDonald's"
                WHEN a.store_name = 'KFC'                                                       THEN 'KFC'
                WHEN a.store_name IN ('Zahir Kebab', 'Zahid Kebab', 'Noor Kebab',
                                      'Ryżowa Buła', 'Rollo Pizza Express')                     THEN 'Zahir Kebab'
                WHEN a.store_name IN ('Pasibus', 'Pasibus Galeria Arkadia')                     THEN 'Pasibus'
                WHEN a.store_name IN ('Pizza Hut', 'Zapiekarony od Pizza Hut')                  THEN 'Pizza Hut'
                WHEN a.store_name LIKE 'Domino%Pizza%'                                          THEN "Domino's Pizza"
                WHEN a.store_name LIKE '%Burger King%'                                          THEN 'Burger King'
                WHEN a.store_name IN ('MAX Premium Burgers', 'Zielone Menu z MAX')              THEN 'MAX Premium Burgers'
            END AS normalized_store_name,
            a.email,
            a.team,
            a.week,
            a.total_purchase,
            a.orders,
            a.total_purchase / NULLIF(a.orders, 0) AS AOV,
            b.dhegmv,
            c.revenue AS ads_revenue,
            e.sum_cancelled,
            e.total_ops_orders,
            p.total_discounts_partner_funded
        FROM orders a
        LEFT JOIN gmv b    ON a.store_name = b.store_name AND a.week = b.week
        LEFT JOIN ads c    ON a.store_name = c.store_name AND a.week = c.week
        LEFT JOIN ops e    ON a.store_name = e.store_name AND a.week = e.week
        LEFT JOIN promki p ON a.store_name = p.store_name AND a.week = p.week
    ),

    combined_results AS (
        -- SEKCJA 1: 8 kluczowych partnerów
        SELECT
            normalized_store_name AS store_name,
            'aggregated@glovo.com' AS email,
            'Big Chain' AS team,
            week,
            SUM(total_purchase) AS total_purchase,
            SUM(orders) AS orders,
            SUM(total_purchase) / NULLIF(SUM(orders), 0) AS AOV,
            SUM(dhegmv) AS dhegmv,
            SUM(ads_revenue) AS ads_revenue,
            COALESCE(SUM(sum_cancelled) / NULLIF(SUM(total_ops_orders), 0), 0) AS cdtp,
            SUM(total_discounts_partner_funded) AS total_discounts_partner_funded
        FROM base_data
        WHERE normalized_store_name IS NOT NULL
        GROUP BY normalized_store_name, week

        UNION ALL

        -- SEKCJA 2: Pozostałe Big Chain
        SELECT
            store_name, email, team, week,
            total_purchase, orders, AOV, dhegmv, ads_revenue,
            COALESCE(sum_cancelled / NULLIF(total_ops_orders, 0), 0) AS cdtp,
            total_discounts_partner_funded
        FROM base_data
        WHERE team = 'Big Chain' AND normalized_store_name IS NULL

        UNION ALL

        -- SEKCJA 3: TOTAL BIG CHAINS
        SELECT
            'TOTAL BIG CHAINS', 'aggregated@glovo.com', 'Big Chain', week,
            SUM(total_purchase), SUM(orders),
            SUM(total_purchase) / NULLIF(SUM(orders), 0),
            SUM(dhegmv), SUM(ads_revenue),
            COALESCE(SUM(sum_cancelled) / NULLIF(SUM(total_ops_orders), 0), 0),
            SUM(total_discounts_partner_funded)
        FROM base_data
        WHERE normalized_store_name IS NOT NULL OR team = 'Big Chain'
        GROUP BY week

        UNION ALL

        -- SEKCJA 4: TOTAL PL
        SELECT
            'TOTAL PL', 'aggregated@glovo.com', 'PL', week,
            SUM(total_purchase), SUM(orders),
            SUM(total_purchase) / NULLIF(SUM(orders), 0),
            SUM(dhegmv), SUM(ads_revenue),
            COALESCE(SUM(sum_cancelled) / NULLIF(SUM(total_ops_orders), 0), 0),
            SUM(total_discounts_partner_funded)
        FROM base_data
        GROUP BY week
    )

    SELECT
        store_name,
        email,
        team,
        DATE_ADD(week, INTERVAL 52 WEEK) AS week,
        total_purchase,
        orders,
        AOV,
        dhegmv,
        ads_revenue,
        cdtp,
        total_discounts_partner_funded
    FROM combined_results
    ORDER BY week DESC, store_name;
  `;

  Logger.log('Starting Query for sheet: BC YoY...');
  runQueryAndOutputToSheet(queryBCYoY, 'BC YoY', PROJECT_ID);
  Logger.log('Sheet BC YoY updated successfully!');
}

// ============================================================================
// 4. ZAKŁADKA: Regions monthly
// ============================================================================
function runQuery_Regions_monthly() {
  const queryRegionsMonthly = `
    WITH date_filter AS (
        SELECT
            DATE_SUB(CURRENT_DATE(), INTERVAL 14 MONTH) AS min_date,
            DATE(DATE_TRUNC(CURRENT_DATE(), MONTH)) AS current_month_start
    ),

    target_stores AS (
        SELECT DISTINCT
            seg.store_id,
            CASE
                WHEN seg.city_code IN ('BZG', 'KTW', 'QLU', 'QYY', 'RZE', 'SZY', 'SZZ') THEN 'Tier 3'
                WHEN seg.city_code IN ('OPL', 'TUN') THEN 'Tier 4'
                ELSE seg.city_code
            END AS city_code
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.exported__partner_segmentation_daily_partner_segmentation\` seg
        LEFT JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.pl_mapping_table__mapping_pl_v2\` map
            ON seg.email = map.mapping_email
        WHERE seg.p_end_date IS NULL
            AND seg.city_code IN ('WAW', 'WRO', 'KRA', 'POZ', 'LOD', 'GDN', 'BZG', 'KTW', 'QLU', 'QYY', 'RZE', 'SZY', 'SZZ', 'OPL', 'TUN')
            AND (
                map.team IN ('Center', 'East', 'North', 'South East', 'South West', 'West', 'South')
                OR seg.email IN (
                    'karolina.bien@glovoapp.com', 'katarzyna.strzalkowska@glovoapp.com', 'michal.nawrocki@glovoapp.com',
                    'barbara.tulacz@glovoapp.com', 'paulina.szczubel@glovoapp.com', 'hanna.branczewska@glovoapp.com',
                    'mateusz.wojcik@glovoapp.com', 'mateusz.michalski@glovoapp.com', 'wiktoria.jedrasiak@glovoapp.com',
                    'iwona.hajdun@glovoapp.com', 'kasia.kwasniak@glovoapp.com', 'adriana.jalocha@glovoapp.com',
                    'konrad.tomaszewski@glovoapp.com', 'marta.peret@glovoapp.com', 'agnieszka.sucharska@glovoapp.com',
                    'wiktor.kulis@glovoapp.com', 'kacper.ozimek@glovoapp.com', 'rafal.lieder@glovoapp.com',
                    'olga.kaniowska@glovoapp.com', 'robert.tarnowski@glovoapp.com', 'jakub.olszowka@glovoapp.com',
                    'blazej.pietrzak@glovoapp.com', 'lukasz.makolus@glovoapp.com'
                )
            )
    ),

    orders AS (
        SELECT
            ts.city_code,
            DATE(DATE_TRUNC(o.order_activated_local_at, MONTH)) AS month,
            SUM(o.order_total_purchase_eur) AS total_purchase,
            COUNT(DISTINCT o.order_id) AS orders,
            SUM(o.order_total_purchase_eur)/NULLIF(COUNT(DISTINCT o.order_id), 0) AS AOV
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.order_descriptors__order_descriptors_v3\` o
        INNER JOIN target_stores ts ON CAST(o.store_id AS STRING) = CAST(ts.store_id AS STRING)
        CROSS JOIN date_filter
        WHERE o.order_final_status = 'DeliveredStatus' AND o.order_vertical = 'Food' AND o.order_country_code = 'PL'
          AND DATE(o.order_activated_local_at) >= date_filter.min_date
        GROUP BY 1, 2
    ),

    total_city_orders AS (
        SELECT
            CASE
                WHEN seg.city_code IN ('BZG', 'KTW', 'QLU', 'QYY', 'RZE', 'SZY', 'SZZ') THEN 'Tier 3'
                WHEN seg.city_code IN ('OPL', 'TUN') THEN 'Tier 4'
                ELSE seg.city_code
            END AS city_code,
            DATE(DATE_TRUNC(o.order_activated_local_at, MONTH)) AS month,
            COUNT(DISTINCT o.order_id) AS total_city_orders_count
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.order_descriptors__order_descriptors_v3\` o
        INNER JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.exported__partner_segmentation_daily_partner_segmentation\` seg
            ON CAST(seg.store_id AS STRING) = CAST(o.store_id AS STRING) AND seg.p_end_date IS NULL
        CROSS JOIN date_filter
        WHERE o.order_final_status = 'DeliveredStatus' AND o.order_vertical = 'Food' AND o.order_country_code = 'PL'
          AND DATE(o.order_activated_local_at) >= date_filter.min_date
          AND seg.city_code IN ('WAW', 'WRO', 'KRA', 'POZ', 'LOD', 'GDN', 'BZG', 'KTW', 'QLU', 'QYY', 'RZE', 'SZY', 'SZZ', 'OPL', 'TUN')
        GROUP BY 1, 2
    ),

    gmv AS (
        SELECT
            ts.city_code,
            DATE(DATE_TRUNC(pnl_order_level.order_started_local_at, MONTH)) AS month,
            COALESCE(SUM(pnl_order_level.dhegmv_eur), 0) AS dhegmv
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.financial_reports_pnl__pnl_order_level\` AS pnl_order_level
        CROSS JOIN date_filter
        INNER JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.financial_metrics__financial_order_metrics\` AS financial_order_metrics
            ON pnl_order_level.order_id = financial_order_metrics.order_id
            AND DATE(pnl_order_level.p_creation_date) = financial_order_metrics.p_creation_date
        INNER JOIN target_stores ts ON CAST(financial_order_metrics.store_id AS STRING) = CAST(ts.store_id AS STRING)
        WHERE DATE(pnl_order_level.p_creation_date) >= date_filter.min_date AND pnl_order_level.order_country_code = 'PL' AND pnl_order_level.order_vertical = 'Food' AND financial_order_metrics.order_final_status = 'DeliveredStatus'
        GROUP BY 1, 2
    ),

    ads AS (
        SELECT
            ts.city_code,
            DATE(DATE_TRUNC(p_report_date, MONTH)) AS month,
            COALESCE(SUM(partner_ads_sale_order_items.amount_eur), 0) AS revenue
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.ads_revenue__partner_ads_sale_order_items\` AS partner_ads_sale_order_items
        CROSS JOIN date_filter
        INNER JOIN target_stores ts ON CAST(partner_ads_sale_order_items.store_id AS STRING) = CAST(ts.store_id AS STRING)
        WHERE DATE(p_report_date) >= date_filter.min_date AND partner_ads_sale_order_items.action IN ('Credit Note', 'Invoice') AND partner_ads_sale_order_items.country_code = 'PL'
          AND (partner_ads_sale_order_items.store_vertical IS NULL OR partner_ads_sale_order_items.store_vertical = 'Food') AND partner_ads_sale_order_items.opportunity_status = 'Closed Won'
        GROUP BY 1, 2
    ),

    ops AS (
        SELECT
            ts.city_code,
            DATE(DATE_TRUNC(TIMESTAMP(a.p_created_date), MONTH)) AS month,
            COUNT(CASE WHEN a.is_cancelled_due_to_partner OR a.is_cancelled_store_closed_after_order_creation THEN 1 END) as sum_cancelled,
            COUNT(DISTINCT a.order_id) as total_ops_orders
        FROM \`fulfillment-dwh-production\`.\`curated_data_shared_glovo\`.\`vendor_northstar_metrics_order_level_join__order_level_northstar_metrics_join\` AS a
        CROSS JOIN date_filter
        INNER JOIN target_stores ts ON CAST(a.store_id AS STRING) = CAST(ts.store_id AS STRING)
        WHERE a.country_code = 'PL'
        AND DATE(a.p_created_date) >= date_filter.min_date
        AND a.region IS NOT NULL
        GROUP BY 1, 2
    ),

    promki AS (
        SELECT
            DATE(DATE_TRUNC(TIMESTAMP(p_creation_date), MONTH)) AS month,
            ts.city_code,
            COALESCE(SUM(promos_okr_tracker.total_promotool_discounts_partner_funded ), 0) AS total_discounts_partner_funded
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.promos_okr__promos_okr_tracker_v2\` AS promos_okr_tracker
        CROSS JOIN date_filter
        INNER JOIN target_stores ts ON CAST(promos_okr_tracker.store_id AS STRING) = CAST(ts.store_id AS STRING)
        WHERE promos_okr_tracker.country_code = 'PL' AND promos_okr_tracker.vertical = 'Food' and  DATE(p_creation_date) >= date_filter.min_date
        GROUP BY 1, 2
    ),

    base_data AS (
        SELECT
            a.city_code,
            a.month,
            a.total_purchase,
            a.orders AS ma_orders,
            tco.total_city_orders_count,
            a.AOV,
            b.dhegmv,
            c.revenue AS ads_revenue,
            COALESCE(e.sum_cancelled / NULLIF(e.total_ops_orders, 0), 0) as cdtp,
            p.total_discounts_partner_funded
        FROM orders a
        LEFT JOIN total_city_orders tco ON a.city_code = tco.city_code AND a.month = tco.month
        LEFT JOIN gmv b ON a.city_code = b.city_code AND a.month = b.month
        LEFT JOIN ads c ON a.city_code = c.city_code AND a.month = c.month
        LEFT JOIN ops e ON a.city_code = e.city_code AND a.month = e.month
        LEFT JOIN promki p ON a.city_code = p.city_code AND a.month = p.month
    ),

    final_ranking AS (
        SELECT
            *,
            DENSE_RANK() OVER (ORDER BY month DESC) AS month_rank
        FROM base_data
        CROSS JOIN date_filter
        WHERE month < date_filter.current_month_start
    )

    SELECT
        city_code,
        month,
        total_purchase,
        ma_orders,
        total_city_orders_count,
        AOV,
        dhegmv,
        ads_revenue,
        cdtp,
        total_discounts_partner_funded
    FROM final_ranking
    WHERE month_rank <= 3
    ORDER BY month DESC, city_code;
  `;

  Logger.log('Starting Query for sheet: Regions monthly...');
  runQueryAndOutputToSheet(queryRegionsMonthly, 'Regions monthly', PROJECT_ID);
  Logger.log('Sheet Regions monthly updated successfully!');
}

// ============================================================================
// 5. ZAKŁADKA: BC YTD YoY
// ============================================================================
function runQuery_BC_YTD_YoY() {
  const queryBCYTDYoY = `
    -- ============================================================================
    -- BC WBR - YTD YoY QUERY (HYBRID LOGIC + v3 + p_creation_date)
    -- ============================================================================

    WITH date_bounds AS (
        SELECT
            EXTRACT(ISOWEEK FROM CURRENT_DATE()) - 1 AS last_completed_iso_week,
            EXTRACT(YEAR FROM CURRENT_DATE()) AS current_year,
            EXTRACT(YEAR FROM CURRENT_DATE()) - 1 AS previous_year,
            DATE(EXTRACT(YEAR FROM CURRENT_DATE()) - 1, 1, 1) AS min_date
    ),

    store_name_mapping AS (
        SELECT
            store_name,
            CASE
                WHEN store_name IN ("McDonald's", 'McDonalds')                                  THEN "McDonald's"
                WHEN store_name = 'KFC'                                                         THEN 'KFC'
                WHEN store_name IN ('Zahir Kebab', 'Zahid Kebab', 'Noor Kebab',
                                    'Ryżowa Buła', 'Rollo Pizza Express')                         THEN 'Zahir Kebab'
                WHEN store_name IN ('Pasibus', 'Pasibus Galeria Arkadia')                         THEN 'Pasibus'
                WHEN store_name IN ('Pizza Hut', 'Zapiekarony od Pizza Hut')                      THEN 'Pizza Hut'
                WHEN store_name LIKE 'Domino%Pizza%'                                              THEN "Domino's Pizza"
                WHEN store_name LIKE '%Burger King%'                                              THEN 'Burger King'
                WHEN store_name IN ('MAX Premium Burgers', 'Zielone Menu z MAX')                  THEN 'MAX Premium Burgers'
                ELSE NULL
            END AS normalized_store_name
        FROM (
            SELECT DISTINCT store_name
            FROM \`fulfillment-dwh-production.curated_data_shared_glovo.order_descriptors__order_descriptors_v3\`
            WHERE order_country_code = 'PL' AND order_vertical = 'Food'
              AND DATE(p_creation_date) >= DATE(EXTRACT(YEAR FROM CURRENT_DATE()) - 1, 1, 1)
        )
    ),

    orders_raw AS (
        SELECT
            o.store_name,
            seg.email,
            CASE
                WHEN o.store_name = 'Pasibus' THEN 'Big Chain'
                ELSE map.team
            END AS team,
            EXTRACT(ISOYEAR FROM DATE(o.p_creation_date)) AS iso_year,
            EXTRACT(ISOWEEK FROM DATE(o.p_creation_date)) AS iso_week,
            o.order_total_purchase_eur,
            o.order_id
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.order_descriptors__order_descriptors_v3\` o
        LEFT JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.exported__partner_segmentation_daily_partner_segmentation\` seg
            ON seg.store_id = o.store_id AND seg.p_end_date IS NULL
        LEFT JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.pl_mapping_table__mapping_pl_v2\` map
            ON map.mapping_email = seg.email
        CROSS JOIN date_bounds
        WHERE o.order_final_status = 'DeliveredStatus'
          AND o.order_vertical = 'Food'
          AND o.order_country_code = 'PL'
          AND DATE(o.p_creation_date) >= date_bounds.min_date
    ),

    orders_ytd AS (
        SELECT
            o.store_name,
            ANY_VALUE(o.email) AS email,
            ANY_VALUE(o.team) AS team,
            o.iso_year,
            SUM(o.order_total_purchase_eur) AS total_purchase,
            COUNT(DISTINCT o.order_id) AS orders
        FROM orders_raw o
        CROSS JOIN date_bounds db
        WHERE o.iso_week <= db.last_completed_iso_week
          AND o.iso_year IN (db.current_year, db.previous_year)
        GROUP BY o.store_name, o.iso_year
    ),

    gmv_ytd AS (
        SELECT
            financial_order_metrics.store_name,
            EXTRACT(ISOYEAR FROM pnl_order_level.order_started_local_at) AS iso_year,
            COALESCE(SUM(pnl_order_level.dhegmv_eur), 0) AS dhegmv
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.financial_reports_pnl__pnl_order_level\` AS pnl_order_level
        CROSS JOIN date_bounds db
        INNER JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.financial_metrics__financial_order_metrics\` AS financial_order_metrics
            ON pnl_order_level.order_id = financial_order_metrics.order_id
            AND DATE(pnl_order_level.p_creation_date) = financial_order_metrics.p_creation_date
        WHERE DATE(pnl_order_level.p_creation_date) >= db.min_date
          AND pnl_order_level.order_country_code = 'PL'
          AND pnl_order_level.order_vertical = 'Food'
          AND financial_order_metrics.order_final_status = 'DeliveredStatus'
          AND EXTRACT(ISOWEEK FROM pnl_order_level.order_started_local_at) <= db.last_completed_iso_week
          AND EXTRACT(ISOYEAR FROM pnl_order_level.order_started_local_at) IN (db.current_year, db.previous_year)
        GROUP BY 1, 2
    ),

    ads_ytd AS (
        SELECT
            store_name,
            EXTRACT(ISOYEAR FROM p_report_date) AS iso_year,
            COALESCE(SUM(amount_eur), 0) AS revenue
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.ads_revenue__partner_ads_sale_order_items\`
        CROSS JOIN date_bounds db
        WHERE DATE(p_report_date) >= db.min_date
          AND action IN ('Credit Note', 'Invoice')
          AND country_code = 'PL'
          AND (store_vertical IS NULL OR store_vertical = 'Food')
          AND opportunity_status = 'Closed Won'
          AND EXTRACT(ISOWEEK FROM p_report_date) <= db.last_completed_iso_week
          AND EXTRACT(ISOYEAR FROM p_report_date) IN (db.current_year, db.previous_year)
        GROUP BY 1, 2
    ),

    ops_ytd AS (
        SELECT
            store_name,
            EXTRACT(ISOYEAR FROM DATE(p_created_date)) AS iso_year,
            COUNT(CASE WHEN is_cancelled_due_to_partner OR is_cancelled_store_closed_after_order_creation THEN 1 END) AS sum_cancelled,
            COUNT(DISTINCT order_id) AS total_ops_orders
        FROM \`fulfillment-dwh-production\`.\`curated_data_shared_glovo\`.\`vendor_northstar_metrics_order_level_join__order_level_northstar_metrics_join\` AS a
        CROSS JOIN date_bounds db
        WHERE a.country_code = 'PL'
          AND DATE(a.p_created_date) >= db.min_date
          AND a.region IS NOT NULL
          AND EXTRACT(ISOWEEK FROM DATE(a.p_created_date)) <= db.last_completed_iso_week
          AND EXTRACT(ISOYEAR FROM DATE(a.p_created_date)) IN (db.current_year, db.previous_year)
        GROUP BY 1, 2
    ),

    promki_ytd AS (
        SELECT
            store_name,
            EXTRACT(ISOYEAR FROM p_creation_date) AS iso_year,
            COALESCE(SUM(total_promotool_discounts_partner_funded), 0) AS total_discounts_partner_funded
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.promos_okr__promos_okr_tracker_v2\`
        CROSS JOIN date_bounds db
        WHERE country_code = 'PL'
          AND vertical = 'Food'
          AND DATE(p_creation_date) >= db.min_date
          AND EXTRACT(ISOWEEK FROM p_creation_date) <= db.last_completed_iso_week
          AND EXTRACT(ISOYEAR FROM p_creation_date) IN (db.current_year, db.previous_year)
        GROUP BY 1, 2
    ),

    base_data AS (
        SELECT
            a.store_name,
            m.normalized_store_name,
            a.email,
            a.team,
            a.iso_year,
            a.total_purchase,
            a.orders,
            a.total_purchase / NULLIF(a.orders, 0) AS AOV,
            b.dhegmv,
            c.revenue AS ads_revenue,
            e.sum_cancelled,
            e.total_ops_orders,
            p.total_discounts_partner_funded
        FROM orders_ytd a
        LEFT JOIN store_name_mapping m ON a.store_name = m.store_name
        LEFT JOIN gmv_ytd b    ON a.store_name = b.store_name AND a.iso_year = b.iso_year
        LEFT JOIN ads_ytd c    ON a.store_name = c.store_name AND a.iso_year = c.iso_year
        LEFT JOIN ops_ytd e    ON a.store_name = e.store_name AND a.iso_year = e.iso_year
        LEFT JOIN promki_ytd p ON a.store_name = p.store_name AND a.iso_year = p.iso_year
    ),

    combined_results AS (

        -- SEKCJA 1: 8 kluczowych partnerów (NOWA logika)
        SELECT
            normalized_store_name AS store_name,
            'aggregated@glovo.com' AS email,
            'Big Chain' AS team,
            CONCAT('YTD_', CAST(iso_year AS STRING)) AS period,
            SUM(total_purchase) AS total_purchase,
            SUM(orders) AS orders,
            SUM(total_purchase) / NULLIF(SUM(orders), 0) AS AOV,
            SUM(dhegmv) AS dhegmv,
            SUM(ads_revenue) AS ads_revenue,
            COALESCE(SUM(sum_cancelled) / NULLIF(SUM(total_ops_orders), 0), 0) AS cdtp,
            SUM(total_discounts_partner_funded) AS total_discounts_partner_funded
        FROM base_data
        WHERE normalized_store_name IS NOT NULL
        GROUP BY normalized_store_name, iso_year

        UNION ALL

        -- SEKCJA 2: Pozostałe story (STARA logika)
        SELECT
            store_name,
            email,
            team,
            CONCAT('YTD_', CAST(iso_year AS STRING)) AS period,
            total_purchase,
            orders,
            AOV,
            dhegmv,
            ads_revenue,
            COALESCE(sum_cancelled / NULLIF(total_ops_orders, 0), 0) AS cdtp,
            total_discounts_partner_funded
        FROM base_data
        WHERE team = 'Big Chain'
          AND normalized_store_name IS NULL

        UNION ALL

        -- SEKCJA 3: TOTAL BIG CHAINS (bez duplikatów)
        SELECT
            'TOTAL BIG CHAINS' AS store_name,
            'aggregated@glovo.com' AS email,
            'Big Chain' AS team,
            CONCAT('YTD_', CAST(iso_year AS STRING)) AS period,
            SUM(total_purchase) AS total_purchase,
            SUM(orders) AS orders,
            SUM(total_purchase) / NULLIF(SUM(orders), 0) AS AOV,
            SUM(dhegmv) AS dhegmv,
            SUM(ads_revenue) AS ads_revenue,
            COALESCE(SUM(sum_cancelled) / NULLIF(SUM(total_ops_orders), 0), 0) AS cdtp,
            SUM(total_discounts_partner_funded) AS total_discounts_partner_funded
        FROM base_data
        WHERE normalized_store_name IS NOT NULL
           OR (team = 'Big Chain' AND normalized_store_name IS NULL)
        GROUP BY iso_year

        UNION ALL

        -- SEKCJA 4: TOTAL PL (wszystkie story Food w PL)
        SELECT
            'TOTAL PL' AS store_name,
            'aggregated@glovo.com' AS email,
            'PL' AS team,
            CONCAT('YTD_', CAST(iso_year AS STRING)) AS period,
            SUM(total_purchase) AS total_purchase,
            SUM(orders) AS orders,
            SUM(total_purchase) / NULLIF(SUM(orders), 0) AS AOV,
            SUM(dhegmv) AS dhegmv,
            SUM(ads_revenue) AS ads_revenue,
            COALESCE(SUM(sum_cancelled) / NULLIF(SUM(total_ops_orders), 0), 0) AS cdtp,
            SUM(total_discounts_partner_funded) AS total_discounts_partner_funded
        FROM base_data
        GROUP BY iso_year
    )

    SELECT
        store_name,
        email,
        team,
        period,
        total_purchase,
        orders,
        AOV,
        dhegmv,
        ads_revenue,
        cdtp,
        total_discounts_partner_funded
    FROM combined_results
    ORDER BY period DESC, store_name;
  `;

  Logger.log('Starting Query for sheet: BC YTD YoY...');
  runQueryAndOutputToSheet(queryBCYTDYoY, 'BC YTD YoY', PROJECT_ID);
  Logger.log('Sheet BC YTD YoY updated successfully!');
}

// ============================================================================
// 6. ZAKŁADKA: Regions weekly
// ============================================================================
function runQuery_Regions_weekly() {
  const queryRegionsWeekly = `
    WITH date_filter AS (
        SELECT
            DATE_SUB(CURRENT_DATE('UTC'), INTERVAL 7 WEEK) AS min_date,
            DATE(DATE_TRUNC(CURRENT_DATE('UTC'), WEEK(MONDAY))) AS current_week_start
    ),

    target_stores AS (
        -- === 1. WARSZAWA: Pełna lista z Lookera (odporna na zamknięcie sklepu) ===
        SELECT
            CAST(store_id AS INT64) AS store_id,
            'WAW' AS city_code
        FROM UNNEST([
            381098, 456563, 481698, 540958, 545388, 342911, 391656, 412155, 435137, 480763, 486862, 518936, 135276, 169899, 604775, 606555, 46916, 354124, 55706, 342676, 532691, 578777, 595345, 606557, 238806, 373957, 508350, 531996, 606078, 105092, 439945, 359193, 489629, 60631, 367676, 287448, 537403, 61034, 447051, 476137, 490680, 505600, 513181, 49256, 597897, 612302, 51078, 92495, 278259, 367565, 487977, 597962, 56175, 95885, 329629, 408360, 62895, 507747, 602688, 610634, 126767, 501226, 604372, 606463, 123335, 95893, 593759, 602667, 610827, 64197, 316571, 65240, 491235, 602670, 161853, 396291, 240516, 192299, 390786, 488776, 505389, 51062, 347236, 478099, 602658, 606077, 71747, 87307, 421984, 490617, 581494, 60321, 47017, 490805, 454470, 517228, 595426, 593701, 139366, 572069, 47085, 616168, 61056, 386369, 446061, 540959, 502260, 537400, 551893, 579682, 609782, 88959, 296469, 453743, 47046, 579810, 332724, 494859, 534126, 595430, 611545, 611711, 440952, 490633, 552645, 582783, 607579, 386356, 421791, 481742, 488217, 604371, 475416, 92500, 497184, 62574, 64938, 353129, 359142, 497737, 581943, 605060, 205021, 487613, 526646, 537142, 69589, 303204, 567004, 46976, 47100, 139938, 610961, 421484, 486914, 490684, 539718, 610543, 526535, 542632, 604884, 100582, 442532, 452333, 490669, 494490, 560468, 198634, 602961, 63182, 111900, 420397, 490606, 526619, 571406, 603937, 95890, 400539, 446235, 480935, 487986, 216211, 71836, 374517, 413892, 567403, 596574, 63978, 226201, 356725, 448024, 535103, 537776, 566378, 486387, 595251, 503369, 357483, 434423, 483840, 563753, 57851, 370410, 391154, 474704, 595342, 203081, 343949, 544434, 89728, 597967, 605061, 281330, 390883, 600184, 86795, 47061, 469852, 500236, 523490, 616115, 501982, 596823, 609736, 419075, 596306, 606618, 484649, 70067, 384172, 447888, 555941, 573918, 578379, 93420, 419856, 479039, 522804, 527192, 558903, 598004, 615713, 143510, 66660, 421409, 614328, 141131, 440815, 559458, 524762, 551957, 571408, 330425, 409371, 490694, 502312, 46992, 289282, 597949, 490667, 427314, 475872, 505714, 610547, 506316, 183147, 409358, 428893, 595429, 610632, 62511, 435675, 604813, 108906, 446250, 545918, 547983, 606053, 445700, 482502, 577771, 453262, 570887, 56898, 204545, 508818, 436545, 477684, 518945, 541441, 605279, 252902, 547716, 565211, 610630, 447642, 564945, 582346, 59816, 73454, 182433, 408573, 49225, 451089, 537407, 62903, 316207, 439819, 581755, 552044, 564787, 610545, 443472, 490782, 561260, 56293, 354790, 517993, 597954, 602669, 607888, 610546, 449809, 462388, 469913, 483873, 526229, 354113, 513747, 555707, 258708, 365870, 577166, 603988, 93833, 205387, 482622, 526542, 532651, 603976, 605886, 610548, 492448, 610544, 357693, 501473, 490657, 518539, 521714, 537775, 542106, 598999, 602933, 615884, 47047, 529768, 540704, 579656, 566306, 605812, 607132, 183237, 433094, 577714, 615757, 296381, 610625, 98347, 462364, 616186, 611999, 612074
        ]) AS store_id

        UNION DISTINCT

        -- === 2. RESZTA POLSKI: Zostaje po staremu z segmentacji ===
        SELECT DISTINCT
            seg.store_id,
            CASE
                WHEN seg.city_code IN ('BZG', 'KTW', 'QLU', 'QYY', 'RZE', 'SZY', 'SZZ') THEN 'Tier 3'
                WHEN seg.city_code IN ('OPL', 'TUN') THEN 'Tier 4'
                ELSE seg.city_code
            END AS city_code
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.exported__partner_segmentation_daily_partner_segmentation\` seg
        LEFT JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.pl_mapping_table__mapping_pl_v2\` map
            ON seg.email = map.mapping_email
        WHERE seg.p_end_date IS NULL
            AND seg.city_code IN ('WRO', 'KRA', 'POZ', 'LOD', 'GDN', 'BZG', 'KTW', 'QLU', 'QYY', 'RZE', 'SZY', 'SZZ', 'OPL', 'TUN')
            AND (
                map.team IN ('Center', 'East', 'North', 'South East', 'South West', 'West', 'South')
                OR seg.email IN (
                    'karolina.bien@glovoapp.com', 'katarzyna.strzalkowska@glovoapp.com', 'michal.nawrocki@glovoapp.com',
                    'barbara.tulacz@glovoapp.com', 'paulina.szczubel@glovoapp.com', 'hanna.branczewska@glovoapp.com',
                    'mateusz.wojcik@glovoapp.com', 'mateusz.michalski@glovoapp.com', 'wiktoria.jedrasiak@glovoapp.com',
                    'iwona.hajdun@glovoapp.com', 'kasia.kwasniak@glovoapp.com', 'adriana.jalocha@glovoapp.com',
                    'konrad.tomaszewski@glovoapp.com', 'marta.peret@glovoapp.com', 'agnieszka.sucharska@glovoapp.com',
                    'wiktor.kulis@glovoapp.com', 'kacper.ozimek@glovoapp.com', 'rafal.lieder@glovoapp.com',
                    'olga.kaniowska@glovoapp.com', 'robert.tarnowski@glovoapp.com', 'jakub.olszowka@glovoapp.com',
                    'blazej.pietrzak@glovoapp.com', 'lukasz.makolus@glovoapp.com'
                )
            )
    ),

    orders AS (
        SELECT
            COALESCE(sales.city_code, looker.city_code) AS city_code,
            COALESCE(sales.week, looker.week) AS week,
            COALESCE(sales.total_purchase, 0) AS total_purchase,
            COALESCE(looker.orders, 0) AS ma_orders,
            COALESCE(sales.total_purchase, 0) / NULLIF(looker.orders, 0) AS AOV
        FROM (
            SELECT
                ts.city_code,
                DATE(DATE_TRUNC(o.order_activated_local_at, WEEK(MONDAY))) AS week,
                SUM(o.order_total_purchase_eur) AS total_purchase
            FROM \`fulfillment-dwh-production.curated_data_shared_glovo.order_descriptors__order_descriptors_v3\` o
            INNER JOIN target_stores ts ON CAST(o.store_id AS STRING) = CAST(ts.store_id AS STRING)
            CROSS JOIN date_filter
            WHERE o.order_final_status = 'DeliveredStatus' AND o.order_vertical = 'Food' AND o.order_country_code = 'PL'
                AND DATE(o.order_activated_local_at) >= date_filter.min_date
            GROUP BY 1, 2
        ) sales
        FULL OUTER JOIN (
            -- Zliczanie stricte jak w Lookerze (z HAVING i aktywnością adresów)
            SELECT
                city_code,
                week,
                SUM(number_of_delivered_orders) AS orders
            FROM (
                SELECT
                    ts.city_code,
                    DATE(DATE_TRUNC(q.p_snapshot_date, WEEK(MONDAY))) AS week,
                    q.store_id,
                    COALESCE(SUM(q.number_of_delivered_orders), 0) AS number_of_delivered_orders
                FROM \`fulfillment-dwh-production.curated_data_shared_glovo.qcommerce_scorecard__qcommerce_scorecard_looker\` q
                INNER JOIN target_stores ts ON CAST(q.store_id AS STRING) = CAST(ts.store_id AS STRING)
                CROSS JOIN date_filter
                WHERE q.country_code = 'PL' AND q.store_vertical = 'Food'
                    AND q.p_snapshot_date >= date_filter.min_date
                    AND (q.store_address_is_active = TRUE OR q.number_of_delivered_orders IS NOT NULL)
                GROUP BY 1, 2, 3
                HAVING COALESCE(SUM(q.number_of_delivered_orders), 0) > 0
            )
            GROUP BY 1, 2
        ) looker ON sales.city_code = looker.city_code AND sales.week = looker.week
    ),

    total_city_orders AS (
        SELECT
            city_code,
            week,
            SUM(number_of_delivered_orders) AS total_city_orders_count
        FROM (
            SELECT
                CASE
                    WHEN q.city_code IN ('BZG', 'KTW', 'QLU', 'QYY', 'RZE', 'SZY', 'SZZ') THEN 'Tier 3'
                    WHEN q.city_code IN ('OPL', 'TUN') THEN 'Tier 4'
                    ELSE q.city_code
                END AS city_code,
                DATE(DATE_TRUNC(q.p_snapshot_date, WEEK(MONDAY))) AS week,
                q.store_id,
                COALESCE(SUM(q.number_of_delivered_orders), 0) AS number_of_delivered_orders
            FROM \`fulfillment-dwh-production.curated_data_shared_glovo.qcommerce_scorecard__qcommerce_scorecard_looker\` q
            CROSS JOIN date_filter
            WHERE q.country_code = 'PL' AND q.store_vertical = 'Food'
                AND q.p_snapshot_date >= date_filter.min_date
                AND q.city_code IN ('WAW', 'WRO', 'KRA', 'POZ', 'LOD', 'GDN', 'BZG', 'KTW', 'QLU', 'QYY', 'RZE', 'SZY', 'SZZ', 'OPL', 'TUN')
                AND (q.store_address_is_active = TRUE OR q.number_of_delivered_orders IS NOT NULL)
            GROUP BY 1, 2, 3
            HAVING COALESCE(SUM(q.number_of_delivered_orders), 0) > 0
        )
        GROUP BY 1, 2
    ),

    gmv AS (
        SELECT
            ts.city_code,
            DATE(DATE_TRUNC(pnl_order_level.order_started_local_at, WEEK(MONDAY))) AS week,
            COALESCE(SUM(pnl_order_level.dhegmv_eur), 0) AS dhegmv
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.financial_reports_pnl__pnl_order_level\` AS pnl_order_level
        CROSS JOIN date_filter
        INNER JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.financial_metrics__financial_order_metrics\` AS financial_order_metrics
            ON pnl_order_level.order_id = financial_order_metrics.order_id
            AND DATE(pnl_order_level.p_creation_date) = financial_order_metrics.p_creation_date
        INNER JOIN target_stores ts ON CAST(financial_order_metrics.store_id AS STRING) = CAST(ts.store_id AS STRING)
        WHERE DATE(pnl_order_level.p_creation_date) >= date_filter.min_date AND pnl_order_level.order_country_code = 'PL' AND pnl_order_level.order_vertical = 'Food' AND financial_order_metrics.order_final_status = 'DeliveredStatus'
        GROUP BY 1, 2
    ),

    ads AS (
        SELECT
            ts.city_code,
            DATE(DATE_TRUNC(p_report_date, WEEK(MONDAY))) AS week,
            COALESCE(SUM(partner_ads_sale_order_items.amount_eur), 0) AS revenue
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.ads_revenue__partner_ads_sale_order_items\` AS partner_ads_sale_order_items
        CROSS JOIN date_filter
        INNER JOIN target_stores ts ON CAST(partner_ads_sale_order_items.store_id AS STRING) = CAST(ts.store_id AS STRING)
        WHERE DATE(p_report_date) >= date_filter.min_date AND partner_ads_sale_order_items.action IN ('Credit Note', 'Invoice') AND partner_ads_sale_order_items.country_code = 'PL'
            AND (partner_ads_sale_order_items.store_vertical IS NULL OR partner_ads_sale_order_items.store_vertical = 'Food') AND partner_ads_sale_order_items.opportunity_status = 'Closed Won'
        GROUP BY 1, 2
    ),

    ops AS (
        SELECT
            ts.city_code,
            DATE(DATE_TRUNC(TIMESTAMP(a.p_created_date), WEEK(MONDAY))) AS week,
            COUNT(CASE WHEN a.is_cancelled_due_to_partner OR a.is_cancelled_store_closed_after_order_creation THEN 1 END) as sum_cancelled,
            COUNT(DISTINCT a.order_id) as total_ops_orders
        FROM \`fulfillment-dwh-production\`.\`curated_data_shared_glovo\`.\`vendor_northstar_metrics_order_level_join__order_level_northstar_metrics_join\` AS a
        CROSS JOIN date_filter
        INNER JOIN target_stores ts ON CAST(a.store_id AS STRING) = CAST(ts.store_id AS STRING)
        WHERE a.country_code = 'PL'
            AND DATE(a.p_created_date) >= date_filter.min_date
            AND a.region IS NOT NULL
        GROUP BY 1, 2
    ),

    promki AS (
        SELECT
            DATE(DATE_TRUNC(TIMESTAMP(p_creation_date), WEEK(MONDAY))) AS week,
            ts.city_code,
            COALESCE(SUM(promos_okr_tracker.total_promotool_discounts_partner_funded ), 0) AS total_discounts_partner_funded
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.promos_okr__promos_okr_tracker_v2\` AS promos_okr_tracker
        CROSS JOIN date_filter
        INNER JOIN target_stores ts ON CAST(promos_okr_tracker.store_id AS STRING) = CAST(ts.store_id AS STRING)
        WHERE promos_okr_tracker.country_code = 'PL' AND promos_okr_tracker.vertical = 'Food' and DATE(p_creation_date) >= date_filter.min_date
        GROUP BY 1, 2
    ),

    base_data AS (
        SELECT
            a.city_code,
            a.week,
            a.total_purchase,
            a.ma_orders,
            tco.total_city_orders_count,
            a.AOV,
            b.dhegmv,
            c.revenue AS ads_revenue,
            COALESCE(e.sum_cancelled / NULLIF(e.total_ops_orders, 0), 0) as cdtp,
            p.total_discounts_partner_funded
        FROM orders a
        LEFT JOIN total_city_orders tco ON a.city_code = tco.city_code AND a.week = tco.week
        LEFT JOIN gmv b ON a.city_code = b.city_code AND a.week = b.week
        LEFT JOIN ads c ON a.city_code = c.city_code AND a.week = c.week
        LEFT JOIN ops e ON a.city_code = e.city_code AND a.week = e.week
        LEFT JOIN promki p ON a.city_code = p.city_code AND a.week = p.week
    ),

    final_ranking AS (
        SELECT
            *,
            DENSE_RANK() OVER (ORDER BY week DESC) AS week_rank
        FROM base_data
        CROSS JOIN date_filter
        WHERE week < date_filter.current_week_start
    )

    SELECT
        city_code,
        week,
        total_purchase,
        ma_orders,
        total_city_orders_count,
        AOV,
        dhegmv,
        ads_revenue,
        cdtp,
        total_discounts_partner_funded
    FROM final_ranking
    WHERE week_rank <= 4
    ORDER BY week DESC, city_code;
  `;

  Logger.log('Starting Query for sheet: Regions weekly...');
  runQueryAndOutputToSheet(queryRegionsWeekly, 'Regions weekly', PROJECT_ID);
  Logger.log('Sheet Regions weekly updated successfully!');
}
// ============================================================================
// 7. ZAKŁADKA: Regions YoY
// ============================================================================
function runQuery_Regions_YoY() {
  const queryRegionsYoY = `
    WITH date_filter_old AS (

        SELECT
            DATE_SUB(DATE_SUB(CURRENT_DATE('UTC'), INTERVAL 7 WEEK), INTERVAL 52 WEEK) AS min_date,
            DATE_SUB(DATE(DATE_TRUNC(CURRENT_DATE('UTC'), WEEK(MONDAY))), INTERVAL 52 WEEK) AS current_week_start
    ),
    date_filter_current AS (
        -- DLA WARSZAWY: wyciąga z obecnego tygodnia wyliczoną w hurtowni bazę YoY
        SELECT
            DATE_SUB(CURRENT_DATE('UTC'), INTERVAL 7 WEEK) AS min_date_curr,
            DATE(DATE_TRUNC(CURRENT_DATE('UTC'), WEEK(MONDAY))) AS current_week_start_curr
    ),

    target_stores AS (

        SELECT CAST(store_id AS INT64) AS store_id, 'WAW' AS city_code
        FROM UNNEST([
            381098, 456563, 481698, 540958, 545388, 342911, 391656, 412155, 435137, 480763, 486862, 518936, 135276, 169899, 604775, 606555, 46916, 354124, 55706, 342676, 532691, 578777, 595345, 606557, 238806, 373957, 508350, 531996, 606078, 105092, 439945, 359193, 489629, 60631, 367676, 287448, 537403, 61034, 447051, 476137, 490680, 505600, 513181, 49256, 597897, 612302, 51078, 92495, 278259, 367565, 487977, 597962, 56175, 95885, 329629, 408360, 62895, 507747, 602688, 610634, 126767, 501226, 604372, 606463, 123335, 95893, 593759, 602667, 610827, 64197, 316571, 65240, 491235, 602670, 161853, 396291, 240516, 192299, 390786, 488776, 505389, 51062, 347236, 478099, 602658, 606077, 71747, 87307, 421984, 490617, 581494, 60321, 47017, 490805, 454470, 517228, 595426, 593701, 139366, 572069, 47085, 616168, 61056, 386369, 446061, 540959, 502260, 537400, 551893, 579682, 609782, 88959, 296469, 453743, 47046, 579810, 332724, 494859, 534126, 595430, 611545, 611711, 440952, 490633, 552645, 582783, 607579, 386356, 421791, 481742, 488217, 604371, 475416, 92500, 497184, 62574, 64938, 353129, 359142, 497737, 581943, 605060, 205021, 487613, 526646, 537142, 69589, 303204, 567004, 46976, 47100, 139938, 610961, 421484, 486914, 490684, 539718, 610543, 526535, 542632, 604884, 100582, 442532, 452333, 490669, 494490, 560468, 198634, 602961, 63182, 111900, 420397, 490606, 526619, 571406, 603937, 95890, 400539, 446235, 480935, 487986, 216211, 71836, 374517, 413892, 567403, 596574, 63978, 226201, 356725, 448024, 535103, 537776, 566378, 486387, 595251, 503369, 357483, 434423, 483840, 563753, 57851, 370410, 391154, 474704, 595342, 203081, 343949, 544434, 89728, 597967, 605061, 281330, 390883, 600184, 86795, 47061, 469852, 500236, 523490, 616115, 501982, 596823, 609736, 419075, 596306, 606618, 484649, 70067, 384172, 447888, 555941, 573918, 578379, 93420, 419856, 479039, 522804, 527192, 558903, 598004, 615713, 143510, 66660, 421409, 614328, 141131, 440815, 559458, 524762, 551957, 571408, 330425, 409371, 490694, 502312, 46992, 289282, 597949, 490667, 427314, 475872, 505714, 610547, 506316, 183147, 409358, 428893, 595429, 610632, 62511, 435675, 604813, 108906, 446250, 545918, 547983, 606053, 445700, 482502, 577771, 453262, 570887, 56898, 204545, 508818, 436545, 477684, 518945, 541441, 605279, 252902, 547716, 565211, 610630, 447642, 564945, 582346, 59816, 73454, 182433, 408573, 49225, 451089, 537407, 62903, 316207, 439819, 581755, 552044, 564787, 610545, 443472, 490782, 561260, 56293, 354790, 517993, 597954, 602669, 607888, 610546, 449809, 462388, 469913, 483873, 526229, 354113, 513747, 555707, 258708, 365870, 577166, 603988, 93833, 205387, 482622, 526542, 532651, 603976, 605886, 610548, 492448, 610544, 357693, 501473, 490657, 518539, 521714, 537775, 542106, 598999, 602933, 615884, 47047, 529768, 540704, 579656, 566306, 605812, 607132, 183237, 433094, 577714, 615757, 296381, 610625, 98347, 462364, 616186, 611999, 612074
        ]) AS store_id

        UNION DISTINCT


        SELECT DISTINCT
            seg.store_id,
            CASE
                WHEN seg.city_code IN ('BZG', 'KTW', 'QLU', 'QYY', 'RZE', 'SZY', 'SZZ') THEN 'Tier 3'
                WHEN seg.city_code IN ('OPL', 'TUN') THEN 'Tier 4'
                ELSE seg.city_code
            END AS city_code
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.exported__partner_segmentation_daily_partner_segmentation\` seg
        LEFT JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.pl_mapping_table__mapping_pl_v2\` map
            ON seg.email = map.mapping_email
        WHERE seg.p_end_date IS NULL
            AND seg.city_code IN ('WRO', 'KRA', 'POZ', 'LOD', 'GDN', 'BZG', 'KTW', 'QLU', 'QYY', 'RZE', 'SZY', 'SZZ', 'OPL', 'TUN')
            AND (
                map.team IN ('Center', 'East', 'North', 'South East', 'South West', 'West', 'South')
                OR seg.email IN (
                    'karolina.bien@glovoapp.com', 'katarzyna.strzalkowska@glovoapp.com', 'michal.nawrocki@glovoapp.com',
                    'barbara.tulacz@glovoapp.com', 'paulina.szczubel@glovoapp.com', 'hanna.branczewska@glovoapp.com',
                    'mateusz.wojcik@glovoapp.com', 'mateusz.michalski@glovoapp.com', 'wiktoria.jedrasiak@glovoapp.com',
                    'iwona.hajdun@glovoapp.com', 'kasia.kwasniak@glovoapp.com', 'adriana.jalocha@glovoapp.com',
                    'konrad.tomaszewski@glovoapp.com', 'marta.peret@glovoapp.com', 'agnieszka.sucharska@glovoapp.com',
                    'wiktor.kulis@glovoapp.com', 'kacper.ozimek@glovoapp.com', 'rafal.lieder@glovoapp.com',
                    'olga.kaniowska@glovoapp.com', 'robert.tarnowski@glovoapp.com', 'jakub.olszowka@glovoapp.com',
                    'blazej.pietrzak@glovoapp.com', 'lukasz.makolus@glovoapp.com'
                )
            )
    ),

    orders AS (
        SELECT
            sales.city_code,
            sales.week,
            sales.total_purchase,
            CASE
                WHEN sales.city_code = 'WAW' THEN COALESCE(looker.orders, 0)
                ELSE sales.orders_old
            END AS ma_orders,
            sales.total_purchase / NULLIF(
                CASE
                    WHEN sales.city_code = 'WAW' THEN COALESCE(looker.orders, 0)
                    ELSE sales.orders_old
                END, 0) AS AOV
        FROM (
            SELECT
                ts.city_code,
                DATE(DATE_TRUNC(o.order_activated_local_at, WEEK(MONDAY))) AS week,
                SUM(o.order_total_purchase_eur) AS total_purchase,
                COUNT(DISTINCT o.order_id) AS orders_old -- Stara logika zliczania
            FROM \`fulfillment-dwh-production.curated_data_shared_glovo.order_descriptors__order_descriptors_v3\` o
            INNER JOIN target_stores ts ON CAST(o.store_id AS STRING) = CAST(ts.store_id AS STRING)
            CROSS JOIN date_filter_old
            WHERE o.order_final_status = 'DeliveredStatus' AND o.order_vertical = 'Food' AND o.order_country_code = 'PL'
                AND DATE(o.order_activated_local_at) >= date_filter_old.min_date
            GROUP BY 1, 2
        ) sales
        LEFT JOIN (

            SELECT
                city_code,
                DATE_SUB(week_curr, INTERVAL 52 WEEK) AS week,
                orders_pre_1year AS orders
            FROM (
                SELECT
                    'WAW' AS city_code,
                    DATE(DATE_TRUNC(q.p_snapshot_date, WEEK(MONDAY))) AS week_curr,
                    ROUND(COALESCE(CAST( ( SUM(DISTINCT (CAST(ROUND(COALESCE( q.number_of_delivered_orders_pre_1year_week  ,0)*(1/1000*1.0), 9) AS NUMERIC) + (cast(cast(concat('0x', substr(to_hex(md5(CAST( q.pk_said_week   AS STRING))), 1, 15)) as int64) as numeric) * 4294967296 + cast(cast(concat('0x', substr(to_hex(md5(CAST( q.pk_said_week   AS STRING))), 16, 8)) as int64) as numeric)) * 0.000000001 )) - SUM(DISTINCT (cast(cast(concat('0x', substr(to_hex(md5(CAST( q.pk_said_week   AS STRING))), 1, 15)) as int64) as numeric) * 4294967296 + cast(cast(concat('0x', substr(to_hex(md5(CAST( q.pk_said_week   AS STRING))), 16, 8)) as int64) as numeric)) * 0.000000001) )  / (1/1000*1.0) AS NUMERIC), 0), 6) AS orders_pre_1year
                FROM \`fulfillment-dwh-production.curated_data_shared_glovo.qcommerce_scorecard__qcommerce_scorecard_looker\` q
                INNER JOIN target_stores ts ON CAST(q.store_id AS STRING) = CAST(ts.store_id AS STRING)
                CROSS JOIN date_filter_current
                WHERE q.country_code = 'PL' AND q.store_vertical = 'Food'
                    AND ts.city_code = 'WAW' -- Filtrujemy by liczyło Lookera TYLKO dla WAW
                    AND q.p_snapshot_date >= date_filter_current.min_date_curr
                    AND (q.store_address_is_active = TRUE OR q.number_of_delivered_orders IS NOT NULL)
                GROUP BY 1, 2
            )
        ) looker ON sales.city_code = looker.city_code AND sales.week = looker.week
    ),

    total_city_orders AS (
        -- DLA RESZTY POLSKI: Stara logika
        SELECT
            CASE
                WHEN seg.city_code IN ('BZG', 'KTW', 'QLU', 'QYY', 'RZE', 'SZY', 'SZZ') THEN 'Tier 3'
                WHEN seg.city_code IN ('OPL', 'TUN') THEN 'Tier 4'
                ELSE seg.city_code
            END AS city_code,
            DATE(DATE_TRUNC(o.order_activated_local_at, WEEK(MONDAY))) AS week,
            COUNT(DISTINCT o.order_id) AS total_city_orders_count
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.order_descriptors__order_descriptors_v3\` o
        INNER JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.exported__partner_segmentation_daily_partner_segmentation\` seg
            ON CAST(seg.store_id AS STRING) = CAST(o.store_id AS STRING) AND seg.p_end_date IS NULL
        CROSS JOIN date_filter_old
        WHERE o.order_final_status = 'DeliveredStatus' AND o.order_vertical = 'Food' AND o.order_country_code = 'PL'
            AND DATE(o.order_activated_local_at) >= date_filter_old.min_date
            AND seg.city_code != 'WAW' -- Wykluczamy WAW z tej logiki
            AND seg.city_code IN ('WRO', 'KRA', 'POZ', 'LOD', 'GDN', 'BZG', 'KTW', 'QLU', 'QYY', 'RZE', 'SZY', 'SZZ', 'OPL', 'TUN')
        GROUP BY 1, 2

        UNION ALL

        -- DLA WARSZAWY: Logika Looker MD5
        SELECT
            city_code,
            DATE_SUB(week_curr, INTERVAL 52 WEEK) AS week,
            orders_pre_1year AS total_city_orders_count
        FROM (
            SELECT
                'WAW' AS city_code,
                DATE(DATE_TRUNC(q.p_snapshot_date, WEEK(MONDAY))) AS week_curr,
                ROUND(COALESCE(CAST( ( SUM(DISTINCT (CAST(ROUND(COALESCE( q.number_of_delivered_orders_pre_1year_week  ,0)*(1/1000*1.0), 9) AS NUMERIC) + (cast(cast(concat('0x', substr(to_hex(md5(CAST( q.pk_said_week   AS STRING))), 1, 15)) as int64) as numeric) * 4294967296 + cast(cast(concat('0x', substr(to_hex(md5(CAST( q.pk_said_week   AS STRING))), 16, 8)) as int64) as numeric)) * 0.000000001 )) - SUM(DISTINCT (cast(cast(concat('0x', substr(to_hex(md5(CAST( q.pk_said_week   AS STRING))), 1, 15)) as int64) as numeric) * 4294967296 + cast(cast(concat('0x', substr(to_hex(md5(CAST( q.pk_said_week   AS STRING))), 16, 8)) as int64) as numeric)) * 0.000000001) )  / (1/1000*1.0) AS NUMERIC), 0), 6) AS orders_pre_1year
            FROM \`fulfillment-dwh-production.curated_data_shared_glovo.qcommerce_scorecard__qcommerce_scorecard_looker\` q
            CROSS JOIN date_filter_current
            WHERE q.country_code = 'PL' AND q.store_vertical = 'Food'
                AND q.p_snapshot_date >= date_filter_current.min_date_curr
                AND q.city_code = 'WAW' -- Obliczamy tylko dla WAW
                AND (q.store_address_is_active = TRUE OR q.number_of_delivered_orders IS NOT NULL)
            GROUP BY 1, 2
        )
    ),

    gmv AS (
        SELECT
            ts.city_code,
            DATE(DATE_TRUNC(pnl_order_level.order_started_local_at, WEEK(MONDAY))) AS week,
            COALESCE(SUM(pnl_order_level.dhegmv_eur), 0) AS dhegmv
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.financial_reports_pnl__pnl_order_level\` AS pnl_order_level
        CROSS JOIN date_filter_old
        INNER JOIN \`fulfillment-dwh-production.curated_data_shared_glovo.financial_metrics__financial_order_metrics\` AS financial_order_metrics
            ON pnl_order_level.order_id = financial_order_metrics.order_id
            AND DATE(pnl_order_level.p_creation_date) = financial_order_metrics.p_creation_date
        INNER JOIN target_stores ts ON CAST(financial_order_metrics.store_id AS STRING) = CAST(ts.store_id AS STRING)
        WHERE DATE(pnl_order_level.p_creation_date) >= date_filter_old.min_date AND pnl_order_level.order_country_code = 'PL' AND pnl_order_level.order_vertical = 'Food' AND financial_order_metrics.order_final_status = 'DeliveredStatus'
        GROUP BY 1, 2
    ),

    ads AS (
        SELECT
            ts.city_code,
            DATE(DATE_TRUNC(p_report_date, WEEK(MONDAY))) AS week,
            COALESCE(SUM(partner_ads_sale_order_items.amount_eur), 0) AS revenue
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.ads_revenue__partner_ads_sale_order_items\` AS partner_ads_sale_order_items
        CROSS JOIN date_filter_old
        INNER JOIN target_stores ts ON CAST(partner_ads_sale_order_items.store_id AS STRING) = CAST(ts.store_id AS STRING)
        WHERE DATE(p_report_date) >= date_filter_old.min_date AND partner_ads_sale_order_items.action IN ('Credit Note', 'Invoice') AND partner_ads_sale_order_items.country_code = 'PL'
            AND (partner_ads_sale_order_items.store_vertical IS NULL OR partner_ads_sale_order_items.store_vertical = 'Food') AND partner_ads_sale_order_items.opportunity_status = 'Closed Won'
        GROUP BY 1, 2
    ),

    ops AS (
        SELECT
            ts.city_code,
            DATE(DATE_TRUNC(TIMESTAMP(a.p_created_date), WEEK(MONDAY))) AS week,
            COUNT(CASE WHEN a.is_cancelled_due_to_partner OR a.is_cancelled_store_closed_after_order_creation THEN 1 END) as sum_cancelled,
            COUNT(DISTINCT a.order_id) as total_ops_orders
        FROM \`fulfillment-dwh-production\`.\`curated_data_shared_glovo\`.\`vendor_northstar_metrics_order_level_join__order_level_northstar_metrics_join\` AS a
        CROSS JOIN date_filter_old
        INNER JOIN target_stores ts ON CAST(a.store_id AS STRING) = CAST(ts.store_id AS STRING)
        WHERE a.country_code = 'PL'
            AND DATE(a.p_created_date) >= date_filter_old.min_date
            AND a.region IS NOT NULL
        GROUP BY 1, 2
    ),

    promki AS (
        SELECT
            DATE(DATE_TRUNC(TIMESTAMP(p_creation_date), WEEK(MONDAY))) AS week,
            ts.city_code,
            COALESCE(SUM(promos_okr_tracker.total_promotool_discounts_partner_funded ), 0) AS total_discounts_partner_funded
        FROM \`fulfillment-dwh-production.curated_data_shared_glovo.promos_okr__promos_okr_tracker_v2\` AS promos_okr_tracker
        CROSS JOIN date_filter_old
        INNER JOIN target_stores ts ON CAST(promos_okr_tracker.store_id AS STRING) = CAST(ts.store_id AS STRING)
        WHERE promos_okr_tracker.country_code = 'PL' AND promos_okr_tracker.vertical = 'Food' and DATE(p_creation_date) >= date_filter_old.min_date
        GROUP BY 1, 2
    ),

    base_data AS (
        SELECT
            a.city_code,
            a.week,
            a.total_purchase,
            a.ma_orders,
            tco.total_city_orders_count,
            a.AOV,
            b.dhegmv,
            c.revenue AS ads_revenue,
            COALESCE(e.sum_cancelled / NULLIF(e.total_ops_orders, 0), 0) as cdtp,
            p.total_discounts_partner_funded
        FROM orders a
        LEFT JOIN total_city_orders tco ON a.city_code = tco.city_code AND a.week = tco.week
        LEFT JOIN gmv b ON a.city_code = b.city_code AND a.week = b.week
        LEFT JOIN ads c ON a.city_code = c.city_code AND a.week = c.week
        LEFT JOIN ops e ON a.city_code = e.city_code AND a.week = e.week
        LEFT JOIN promki p ON a.city_code = p.city_code AND a.week = p.week
    ),

    final_ranking AS (
        SELECT
            *,
            DENSE_RANK() OVER (ORDER BY week DESC) AS week_rank
        FROM base_data
        CROSS JOIN date_filter_old
        WHERE week < date_filter_old.current_week_start
    )

    SELECT
        city_code,
        DATE_ADD(week, INTERVAL 52 WEEK) AS week,
        total_purchase,
        ma_orders,
        total_city_orders_count,
        AOV,
        dhegmv,
        ads_revenue,
        cdtp,
        total_discounts_partner_funded
    FROM final_ranking
    WHERE week_rank <= 4
    ORDER BY week DESC, city_code;
  `;

  Logger.log('Starting Query for sheet: Regions YoY...');
  runQueryAndOutputToSheet(queryRegionsYoY, 'Regions YoY', PROJECT_ID);
  Logger.log('Sheet Regions YoY updated successfully!');
}
// ============================================================================
// POMOCNICZA FUNKCJA DO POBIERANIA DANYCH Z BIGQUERY I ZAPISU DO SHEETS
// ============================================================================
function runQueryAndOutputToSheet(query, sheetName, projectId) {
  const request = {
    query: query,
    useLegacySql: false
  };

  let queryResults = BigQuery.Jobs.query(request, projectId);
  const jobId = queryResults.jobReference.jobId;

  let sleepTimeMs = 500;
  while (!queryResults.jobComplete) {
    Utilities.sleep(sleepTimeMs);
    sleepTimeMs *= 2;
    queryResults = BigQuery.Jobs.getQueryResults(projectId, jobId);
  }

  const headers = queryResults.schema.fields.map(field => field.name);
  let data = [];

  let rows = queryResults.rows;

  while (queryResults.pageToken) {
    queryResults = BigQuery.Jobs.getQueryResults(projectId, jobId, {
      pageToken: queryResults.pageToken
    });
    if (queryResults.rows) {
      rows = rows.concat(queryResults.rows);
    }
  }

  if (rows) {
    for (let i = 0; i < rows.length; i++) {
      const cols = rows[i].f;
      const row = cols.map(col => col.v !== null ? col.v : "");
      data.push(row);
    }
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(sheetName);

  if (!sheet) {
    sheet = ss.insertSheet(sheetName);
  } else {
    sheet.clear();
  }

  sheet.appendRow(headers);
  sheet.getRange(1, 1, 1, headers.length).setFontWeight("bold");

  if (data.length > 0) {
    sheet.getRange(2, 1, data.length, headers.length).setValues(data);
  }
}
