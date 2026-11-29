{{ config(materialized='table') }}

with payments as (
    select
        order_id,
        sum(amount_usd) as amount
    from {{ ref('stg_payments') }}
    group by 1
)

select
    o.order_id,
    o.customer_id,
    o.order_date,
    o.status,
    coalesce(p.amount, 0) as amount
from {{ ref('stg_orders') }} o
left join payments p on p.order_id = o.order_id
