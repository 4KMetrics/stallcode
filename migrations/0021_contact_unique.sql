CREATE UNIQUE INDEX uq_link_blocks_one_contact_per_page
ON link_blocks(page_id) WHERE type = 'contact';
