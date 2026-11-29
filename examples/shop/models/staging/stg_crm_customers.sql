select c.*, a.* from {{ source('crm', 'customers') }} c join {{ source('crm', 'accounts') }} a using (id)
