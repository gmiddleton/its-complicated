-- Typical staging pattern: select * from an undocumented source.
select * from {{ source('web', 'sessions') }}
