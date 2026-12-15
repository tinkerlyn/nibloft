-- Personal spaces become ordinary spaces: renamable, shareable, deletable.
-- They used to come first among the spaces a user never placed in their sidebar: place each one there for its owner,
-- after the spaces they placed, so every sidebar keeps its order.
UPDATE `users` SET `space_order` = json_insert(`space_order`, '$[#]', (
  SELECT `w`.`id` FROM `workspaces` `w` JOIN `workspace_members` `m` ON `m`.`workspace_id` = `w`.`id`
  WHERE `m`.`user_id` = `users`.`id` AND `m`.`role` = 'owner' AND `w`.`kind` = 'personal'
    AND `w`.`id` NOT IN (SELECT `value` FROM json_each(`users`.`space_order`))
  ORDER BY `w`.`created_at` LIMIT 1
))
WHERE EXISTS (
  SELECT 1 FROM `workspaces` `w` JOIN `workspace_members` `m` ON `m`.`workspace_id` = `w`.`id`
  WHERE `m`.`user_id` = `users`.`id` AND `m`.`role` = 'owner' AND `w`.`kind` = 'personal'
    AND `w`.`id` NOT IN (SELECT `value` FROM json_each(`users`.`space_order`))
);
--> statement-breakpoint
-- Each keeps the name its owner saw, in the owner's language (it used to be shown in each reader's language).
UPDATE `workspaces` SET `name` = CASE (
    SELECT `locale` FROM `users` WHERE `id` = COALESCE(
      (SELECT `user_id` FROM `workspace_members` WHERE `workspace_id` = `workspaces`.`id` AND `role` = 'owner' LIMIT 1),
      `workspaces`.`created_by`
    )
  )
  WHEN 'fr' THEN 'Espace personnel'
  WHEN 'de' THEN 'Persönlicher Bereich'
  WHEN 'es' THEN 'Espacio personal'
  WHEN 'it' THEN 'Spazio personale'
  ELSE 'Personal space'
END, `kind` = 'shared'
WHERE `kind` = 'personal';
