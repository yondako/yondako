-- 保存済みのメールアドレスを、連携アカウントIDから生成した仮名 (<provider>-<accountId>@users.yondako.invalid) に一括変換する。
-- 自動適用される migration ではなく、本番・開発環境へ手動で適用するメンテナンス用 SQL（元には戻せない）。
--
-- 規則:
-- 1. Google と GitHub の両方を連携している利用者は google-<accountId>@users.yondako.invalid に統一する
-- 2. 同一プロバイダのアカウントが複数ある場合も createdAt, id の昇順で一意に決定する
-- 3. すでに仮名形式の行（変換対象外）や email 以外の列は変更せず、何度再実行しても結果は変わらない
-- 4. Google / GitHub の有効な連携アカウントを持たない未変換利用者がいる場合は、何も変更せずに失敗する
UPDATE user
SET email = (
  SELECT lower(account.providerId || '-' || trim(account.accountId) || '@users.yondako.invalid')
  FROM account
  WHERE account.userId = user.id
    AND account.providerId IN ('google', 'github')
    AND trim(account.accountId) <> ''
  ORDER BY
    CASE account.providerId
      WHEN 'google' THEN 0
      WHEN 'github' THEN 1
    END ASC,
    account.createdAt ASC,
    account.id ASC
  LIMIT 1
)
WHERE email NOT GLOB 'google-?*@users.yondako.invalid'
  AND email NOT GLOB 'github-?*@users.yondako.invalid';
