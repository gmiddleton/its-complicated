select
    c.id as customer_id,
    c.company,
    c.segment,
    a.account_manager,
    a.region
from {{ source('crm', 'customers') }} c
join {{ source('crm', 'accounts') }} a on a.id = c.id
