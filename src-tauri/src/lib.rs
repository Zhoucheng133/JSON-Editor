use std::ffi::OsString;
use std::path::Path;

const MAX_JSON_FILE_SIZE: u64 = 10 * 1024 * 1024;

#[tauri::command]
fn read_json_file(path: String) -> Result<String, String> {
    let metadata = std::fs::metadata(&path).map_err(|e| format!("无法访问文件：{e}"))?;

    if !metadata.is_file() {
        return Err("请选择一个文件而不是文件夹".into());
    }

    if metadata.len() > MAX_JSON_FILE_SIZE {
        return Err("文件大小不能超过 10 MB".into());
    }

    std::fs::read_to_string(&path).map_err(|e| format!("无法读取文件：{e}"))
}

/** 校验文件内容：JSON 只解析一次，JSONL 要求每个非空行都是独立 JSON */
fn validate_content(content: &str, format: &str) -> Result<(), String> {
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    if content.trim().is_empty() {
        return Err("文件内容为空".into());
    }

    if format == "jsonl" {
        for (index, line) in content.lines().enumerate() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            serde_json::from_str::<serde_json::Value>(line)
                .map_err(|e| format!("第 {} 行 JSON 格式错误：{e}", index + 1))?;
        }
    } else {
        serde_json::from_str::<serde_json::Value>(content)
            .map_err(|e| format!("JSON 格式错误：{e}"))?;
    }

    Ok(())
}

/// 保存 JSON / JSONL 到磁盘：先校验格式，再原子写入，避免写坏原文件
#[tauri::command]
fn save_json_file(path: String, content: String, format: String) -> Result<(), String> {
    validate_content(&content, &format)?;

    let target = Path::new(&path);

    if target.as_os_str().is_empty() {
        return Err("文件路径无效".into());
    }
    if target.is_dir() {
        return Err("目标路径是一个文件夹".into());
    }
    if let Some(parent) = target.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            return Err("目标文件夹不存在".into());
        }
    }

    let file_name = target
        .file_name()
        .ok_or_else(|| "文件路径无效".to_string())?;
    let mut temp_name = OsString::from(file_name);
    temp_name.push(".tmp");
    let temp = target.with_file_name(temp_name);

    std::fs::write(&temp, content.as_bytes()).map_err(|e| format!("无法写入文件：{e}"))?;
    std::fs::rename(&temp, target).map_err(|e| {
        let _ = std::fs::remove_file(&temp);
        format!("无法保存文件：{e}")
    })?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::validate_content;

    #[test]
    fn validates_json_documents() {
        assert!(validate_content("{\"a\": 1}", "json").is_ok());
        assert!(validate_content("", "json").is_err());
        assert!(validate_content("{\"a\": 1}\n{\"b\": 2}", "json").is_err());
    }

    #[test]
    fn validates_jsonl_documents() {
        assert!(validate_content("{\"a\":1}\n[1,2]\n\"text\"\n", "jsonl").is_ok());
        // 空行会被忽略
        assert!(validate_content("1\n\n2\n", "jsonl").is_ok());
    }

    #[test]
    fn rejects_invalid_jsonl_with_line_number() {
        let error = validate_content("{\"a\":1}\nnot json\n", "jsonl").unwrap_err();
        assert!(error.contains("第 2 行"), "unexpected error: {error}");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![read_json_file, save_json_file])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
