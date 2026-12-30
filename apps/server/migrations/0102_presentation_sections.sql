-- Until now the page of a row took its properties from a stored layout, and links from its side column: text, backlinks and
-- links in the main column stood at their usual place whatever the layout said, and comments beside the page. From now on a layout that
-- names the text says what is on the page (completeLayout in packages/shared/src/page-arrangement.ts). No editor has written such a
-- layout yet, but the API took them. Those sections are taken out here, so that these pages stay as they are.
UPDATE `database_presentations` SET
	`version` = `version` + 1,
	`document` = json_set(`document`, '$.layouts', json((
		SELECT json_group_array(json(`layout`)) FROM (
			SELECT json_set(l.value, '$.tabs', json((
				SELECT json_group_array(json(`tab`)) FROM (
					SELECT json_set(t.value,
						'$.main', json((SELECT json_group_array(json(value)) FROM (
							SELECT s.value FROM json_each(t.value, '$.main') s
							WHERE s.value ->> '$.kind' NOT IN ('text', 'links', 'comments', 'backlinks') ORDER BY s.key))),
						'$.side', json((SELECT json_group_array(json(value)) FROM (
							SELECT s.value FROM json_each(t.value, '$.side') s
							WHERE s.value ->> '$.kind' NOT IN ('text', 'comments', 'backlinks') ORDER BY s.key)))
					) AS `tab` FROM json_each(l.value, '$.tabs') t ORDER BY t.key))
			)) AS `layout` FROM json_each(`document`, '$.layouts') l ORDER BY l.key))
	))
WHERE `document` IS NOT NULL AND (
	EXISTS (
		SELECT 1 FROM json_each(`document`, '$.layouts') l, json_each(l.value, '$.tabs') t, json_each(t.value, '$.main') s
		WHERE s.value ->> '$.kind' IN ('text', 'links', 'comments', 'backlinks')
	) OR EXISTS (
		SELECT 1 FROM json_each(`document`, '$.layouts') l, json_each(l.value, '$.tabs') t, json_each(t.value, '$.side') s
		WHERE s.value ->> '$.kind' IN ('text', 'comments', 'backlinks')
	)
);
