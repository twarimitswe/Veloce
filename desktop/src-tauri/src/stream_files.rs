use std::{
    fs,
    io::{self, ErrorKind},
    path::{Path, PathBuf},
};

fn parent(save_path: &Path) -> &Path {
    save_path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

fn relative_directory(save_path: &Path) -> io::Result<PathBuf> {
    let name = save_path
        .file_name()
        .ok_or_else(|| io::Error::new(ErrorKind::InvalidInput, "Invalid stream filename"))?;
    Ok(Path::new(".veloce").join("streams").join(name))
}

fn checked_directory(save_path: &Path) -> io::Result<PathBuf> {
    let relative = relative_directory(save_path)?;
    let directory = parent(save_path).join(&relative);
    if directory.canonicalize()? != parent(save_path).canonicalize()?.join(relative) {
        return Err(io::Error::other(
            "The stream workspace points outside its download folder.",
        ));
    }
    Ok(directory)
}

fn file_exists(path: &Path) -> io::Result<bool> {
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn legacy_part_suffix(suffix: &str) -> bool {
    if matches!(suffix, ".part" | ".ytdl") {
        return true;
    }
    suffix.strip_prefix(".part-Frag").is_some_and(|number| {
        let number = number.strip_suffix(".part").unwrap_or(number);
        !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
    })
}

pub(crate) fn prepare(save_path: &Path) -> io::Result<PathBuf> {
    fs::create_dir_all(parent(save_path).join(relative_directory(save_path)?))?;
    let directory = checked_directory(save_path)?;
    let name = save_path.file_name().unwrap().to_string_lossy();
    for entry in fs::read_dir(parent(save_path))? {
        let entry = entry?;
        let entry_name = entry.file_name();
        if !entry_name
            .to_string_lossy()
            .strip_prefix(name.as_ref())
            .is_some_and(legacy_part_suffix)
            || !entry.file_type()?.is_file()
        {
            continue;
        }
        let target = directory.join(entry_name);
        if !file_exists(&target)? {
            fs::rename(entry.path(), target)?;
        }
    }
    Ok(directory.join(name.as_ref()))
}

pub(crate) fn has_files(save_path: &Path) -> bool {
    checked_directory(save_path)
        .and_then(fs::read_dir)
        .is_ok_and(|mut entries| entries.next().is_some())
}

pub(crate) fn remove(save_path: &Path) {
    if let Ok(directory) = checked_directory(save_path) {
        let _ = fs::remove_dir_all(directory);
    }
}

pub(crate) fn publish(staged: &Path, save_path: &Path) -> io::Result<()> {
    if file_exists(save_path)? {
        return Err(io::Error::new(
            ErrorKind::AlreadyExists,
            "A file already exists at the download destination.",
        ));
    }
    fs::rename(staged, save_path)?;
    remove(save_path);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_checkpoints_hidden_until_publish_and_preserves_existing_files() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("episode.mp4");
        for name in [
            "episode.mp4.part",
            "episode.mp4.ytdl",
            "episode.mp4.part-Frag2.part",
        ] {
            fs::write(root.path().join(name), b"checkpoint").unwrap();
        }
        let unrelated = root.path().join("episode.mp4.part.backup");
        fs::write(&unrelated, b"unrelated").unwrap();

        let staged = prepare(&path).unwrap();
        assert_eq!(
            staged,
            root.path().join(".veloce/streams/episode.mp4/episode.mp4")
        );
        assert!(!path.exists());
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 2);
        assert!(has_files(&path));
        assert_eq!(staged, prepare(&path).unwrap());
        fs::write(&staged, b"finished video").unwrap();
        fs::write(&path, b"existing video").unwrap();
        assert_eq!(
            publish(&staged, &path).unwrap_err().kind(),
            ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read(&path).unwrap(), b"existing video");

        fs::remove_file(&path).unwrap();
        publish(&staged, &path).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"finished video");
        assert!(!has_files(&path));
        assert!(unrelated.is_file());
    }
}
