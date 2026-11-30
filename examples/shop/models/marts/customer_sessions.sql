select
    s.customer_id,
    count(s.session_id) as session_count,
    max(s.started_at) as last_seen_at
from {{ ref('stg_sessions') }} s
where s.is_bot = false
group by 1
