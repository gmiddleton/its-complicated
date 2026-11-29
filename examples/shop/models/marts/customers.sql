{{ config(materialized='table') }}
select * from {{ ref('stg_customers') }} c
left join {{ ref('stg_crm_customers') }} using (id)
left join {{ ref('orders') }} o using (id)
