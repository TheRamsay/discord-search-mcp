# Anonymize one Discord API response body (JSON) for use as a test fixture.
# Keeps structure, types, flags, timestamps and snowflake format.
# Replaces text, names, avatars, URLs and filenames with synthetic values and
# remaps every snowflake consistently (same length, same leading digits, so the
# embedded timestamp shifts by at most a few seconds).
#
# walk() is bottom-up, so inside object branches ids are already remapped;
# $unum is therefore keyed by remapped id.
#
# Usage: jq -f scripts/anonymize.jq response.json > fixtures/x.json

def is_snowflake: type == "string" and test("^[0-9]{15,21}$");
def mention_tokens: [scan("<(?:@[!&]?|#)[0-9]{15,21}>")];
def hex32: "0123456789abcdef0123456789abcdef";

. as $root
| ([$root | .. | select(is_snowflake)]
   + [$root | .. | objects | .content? | strings | scan("[0-9]{15,21}")]
  | unique) as $ids
| ($ids | to_entries
   | map({key: .value,
          value: (.value[0:(.value|length) - 7] + ((.key + 1000000) | tostring))})
   | from_entries) as $idmap
| ([$root | .. | objects | select(has("username") and has("id")) | $idmap[.id]] | unique
   | to_entries | map({key: .value, value: (.key + 1)}) | from_entries) as $unum
| walk(
    if type == "object" then
      (if has("username") and has("id") then
         .username = "user\($unum[.id])"
         | (if .global_name != null then .global_name = "User \($unum[.id])" else . end)
         | (if (.avatar | type) == "string" then
              .avatar = (if (.avatar | startswith("a_")) then "a_" else "" end) + hex32
            else . end)
       else . end)
      | (if (.content | type) == "string" and .content != "" then
           .content = ((["synthetic text \(.id // "x" | .[-4:])"] + (.content | mention_tokens)) | join(" "))
         else . end)
      | (if (.filename | type) == "string" then
           .filename = "file." + (.filename | (capture("\\.(?<e>[A-Za-z0-9]{1,5})$").e // "bin"))
         else . end)
      | with_entries(
          if (.value | type) != "string" then .
          elif .key == "title" then .value = "Synthetic title"
          elif .key == "description" then .value = "Synthetic description"
          elif .key == "text" then .value = "Synthetic footer"
          elif .key == "name" then .value = "synthetic"
          elif .key == "label" then .value = "synthetic"
          elif (.key | IN("url", "proxy_url", "icon_url", "proxy_icon_url")) then
            .value = "https://example.invalid/\(.key)"
          elif (.key | IN("placeholder", "asset", "badge", "palette", "analytics_id")) then
            .value = hex32
          elif .key == "tag" then .value = "TAG"
          elif .key == "discriminator" and .value != "0" then .value = "0001"
          else . end)
    elif type == "string" then
      if is_snowflake then $idmap[.]
      else gsub("(?<d>[0-9]{15,21})"; $idmap[.d] // .d) end
    else . end)
