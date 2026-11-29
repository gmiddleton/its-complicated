{{ config(materialized='table') }}
select * from {{ ref('stg_orders') }} o join {{ ref('stg_payments') }} p on p.order_id = o.id
