//! OpenCode подключается MCP-сервером в `~/.config/opencode/opencode.json` (или `opencode.jsonc`)
//! и skills в `~/.config/opencode/skills/`. Хука нет — проект регистрируется окном или CLI.
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use super::{ClientsError, InstallEnv, Result, fsx};

/// Папка OpenCode: `<XDG_CONFIG_HOME>/opencode`, а без переменной `~/.config/opencode`.
fn config_dir(home: &Path, xdg: Option<OsString>) -> PathBuf {
    xdg.filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config"))
        .join("opencode")
}

/// Файл настроек OpenCode: `opencode.jsonc`, если есть только он, иначе `opencode.json`.
pub(super) fn opencode_config(env: &InstallEnv) -> PathBuf {
    let dir = config_dir(&env.home, std::env::var_os("XDG_CONFIG_HOME"));
    let json = dir.join("opencode.json");
    let jsonc = dir.join("opencode.jsonc");
    if !json.exists() && jsonc.exists() {
        jsonc
    } else {
        json
    }
}

pub(super) fn opencode_skills_dir(env: &InstallEnv) -> PathBuf {
    config_dir(&env.home, std::env::var_os("XDG_CONFIG_HOME")).join("skills")
}

fn parse_error(file: &Path, message: impl Into<String>) -> ClientsError {
    ClientsError::Parse {
        file: file.to_path_buf(),
        message: message.into(),
    }
}

/// Корневой объект настроек; пустой файл — пустой объект. Неразбираемый файл — ошибка: bars его
/// не меняет.
fn parse(file: &Path, text: &str) -> Result<Map<String, Value>> {
    let value: Value = jsonc_parser::parse_to_serde_value(text, &Default::default())
        .map_err(|error| parse_error(file, error.to_string()))?;
    match value {
        Value::Object(root) => Ok(root),
        Value::Null => Ok(Map::new()),
        _ => Err(parse_error(file, "корень не объект")),
    }
}

/// Вложенный объект `key`; создаётся, если его нет.
fn object<'a>(
    file: &Path,
    parent: &'a mut Map<String, Value>,
    key: &str,
) -> Result<&'a mut Map<String, Value>> {
    parent
        .entry(key)
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| parse_error(file, format!("{key} не объект")))
}

/// Комментарии JSONC при записи не сохраняются: прежний текст остаётся в копии `.bars-backup`.
fn render(root: &Map<String, Value>) -> String {
    let mut text = serde_json::to_string_pretty(root).expect("JSON сериализуется");
    text.push('\n');
    text
}

/// Получает команду MCP-сервера bars из конфига OpenCode; `None`, если записи нет.
pub fn mcp_command(file: &Path) -> Result<Option<String>> {
    let Some(text) = fsx::read_text(file)? else {
        return Ok(None);
    };
    Ok(Value::Object(parse(file, &text)?)
        .pointer("/mcp/servers/bars/command/0")
        .and_then(Value::as_str)
        .map(str::to_string))
}

/// Запись bars установлена, если есть `mcp.servers.bars` с командой.
pub fn has_mcp(file: &Path) -> Result<bool> {
    Ok(mcp_command(file)?.is_some())
}

/// Пишет или обновляет запись `mcp.servers.bars`; уже правильный файл не переписывается. Прочие
/// поля записи (`disabled`, `timeout`) остаются.
pub fn install_mcp(file: &Path, exe: &Path) -> Result<bool> {
    let command = json!([exe.display().to_string()]);
    fsx::update_text(file, |text| {
        let mut root = parse(file, text.unwrap_or_default())?;
        let mcp = object(file, &mut root, "mcp")?;
        let servers = object(file, mcp, "servers")?;
        let bars = object(file, servers, "bars")?;
        if bars.get("type") == Some(&json!("local")) && bars.get("command") == Some(&command) {
            return Ok(None);
        }
        bars.insert("type".into(), json!("local"));
        bars.insert("command".into(), command.clone());
        Ok(Some(render(&root)))
    })
}

/// Убирает запись `mcp.servers.bars`; чужие записи и настройки не трогает.
pub fn uninstall_mcp(file: &Path) -> Result<bool> {
    fsx::update_text(file, |text| {
        let Some(text) = text else {
            return Ok(None);
        };
        let mut root = parse(file, text)?;
        let removed = root
            .get_mut("mcp")
            .and_then(|mcp| mcp.get_mut("servers"))
            .and_then(Value::as_object_mut)
            .and_then(|servers| servers.shift_remove("bars"));
        Ok(removed.map(|_| render(&root)))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_dir_follows_xdg_config_home() {
        let home = Path::new("home");
        let default = home.join(".config").join("opencode");
        assert_eq!(config_dir(home, None), default);
        assert_eq!(config_dir(home, Some(OsString::new())), default);
        assert_eq!(
            config_dir(home, Some("xdg".into())),
            Path::new("xdg").join("opencode")
        );
    }
}
