select * from {{ source('erp','ledger') }} l join {{ ref('fct_invoices') }} i using (id)
