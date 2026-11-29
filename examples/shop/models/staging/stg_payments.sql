select
    id as payment_id,
    order_id,
    payment_method,
    amount / 100.0 as amount_usd
from {{ ref('raw_payments') }}
