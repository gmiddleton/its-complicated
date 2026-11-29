{{ config(materialized='table') }}

with customer_orders as (
    select
        customer_id,
        count(order_id) as order_count,
        sum(amount) as lifetime_value,
        min(order_date) as first_order_date
    from {{ ref('orders') }}
    group by 1
)

select
    c.customer_id,
    c.full_name,
    c.email,
    crm.segment,
    crm.region,
    coalesce(co.order_count, 0) as order_count,
    coalesce(co.lifetime_value, 0) as lifetime_value,
    co.first_order_date
from {{ ref('stg_customers') }} c
left join {{ ref('stg_crm_customers') }} crm on crm.customer_id = c.customer_id
left join customer_orders co on co.customer_id = c.customer_id
