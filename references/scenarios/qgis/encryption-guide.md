# Encryption Guide

This guide covers encrypting sensitive files using [age](https://github.com/FiloSottile/age) and integrating with DVC.

Use these operations only in a standalone checkout or on an outbound copy, not in a Case Store, on delivery Links, or in a frozen tree.

## When to Encrypt

**Only when user explicitly says a file is sensitive.** Do not decide yourself.

Common sensitive data:
- Government boundary data
- Proprietary wind measurement data
- Client-confidential reports
- Internal planning documents

## Setup

### 1. Generate Encryption Key

```bash
cd project-root

# Generate a new age key
age-keygen -o key.txt

# Output shows public key, e.g.:
# Public key: age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p
```

### 2. Protect the Key with Password

For team sharing, encrypt `key.txt` with a password:

```bash
# Generate password-protected key file for sharing
age -p -o key.txt.age key.txt

# Enter a strong password when prompted
# This creates key.txt.age which CAN be committed
```

To decrypt:
```bash
age -d -o key.txt key.txt.age
# Enter password
```

**Important:**
- `key.txt` → NEVER commit (in `.gitignore`)
- `key.txt.age` → CAN commit (password-protected)

### 3. Update .gitignore

```gitignore
# Age keys
key.txt
!key.txt.age
```

## Encrypting Files

### Single File

```bash
# Encrypt
age -e -i key.txt -o sensitive-data.pdf.age sensitive-data.pdf

# Original can now be deleted (or kept in .gitignore)
rm sensitive-data.pdf
```

### Multiple Files

```bash
# Encrypt all PDFs in a directory
for f in sensitive/*.pdf; do
    age -e -i key.txt -o "$f.age" "$f"
    rm "$f"
done
```

### Directory (tar + encrypt)

```bash
# Bundle and encrypt entire directory
tar czf - sensitive-data/ | age -e -i key.txt -o sensitive-data.tar.gz.age

# Extract
age -d -i key.txt -o - sensitive-data.tar.gz.age | tar xzf -
```

## DVC Integration

Track the `.age` files with DVC:

```bash
# Add encrypted file to DVC
dvc add sensitive-data.pdf.age
git add sensitive-data.pdf.age.dvc .gitignore
git commit -m "Add encrypted sensitive data"
dvc push
```

## Decryption Workflow

```bash
# 1. Decrypt the key (if using team sharing)
age -d -o key.txt key.txt.age

# 2. Decrypt files
age -d -i key.txt -o sensitive-data.pdf sensitive-data.pdf.age

# 3. Work with decrypted file...

# 4. Clean up decrypted files when done
rm sensitive-data.pdf key.txt
```

## Justfile Integration

Add to work directory `Justfile`:

```makefile
# Decrypt inputs (run once after clone)
decrypt:
    @if not exist key.txt age -d -o key.txt ../../key.txt.age
    @for %%f in (input/*.age) do age -d -i key.txt -o "input/%%~nf" "input/%%f"
    @echo "Decrypted input files"

# Clean decrypted files before commit
clean:
    @for %%f in (input/*.age) do if exist "input/%%~nf" del "input/%%~nf"
    @if exist key.txt del key.txt
    @echo "Cleaned decrypted files"
```

Linux/macOS version:
```makefile
decrypt:
    @test -f key.txt || age -d -o key.txt ../../key.txt.age
    @for f in input/*.age; do age -d -i key.txt -o "$${f%.age}" "$$f"; done

clean:
    @for f in input/*.age; do rm -f "$${f%.age}"; done
    @rm -f key.txt
```

## Best Practices

1. **Always encrypt before adding to DVC** — DVC tracks the `.age` file, not the original
2. **Never commit `key.txt`** — always use `key.txt.age` for sharing
3. **Document what's encrypted** in the work directory README
4. **Clean decrypted files** before commits to avoid accidental exposure
5. **Use strong passwords** for `key.txt.age` (12+ chars, mixed case, symbols)
6. **Share passwords separately** from the repository (Slack DM, etc.)

## Recovery

If `key.txt` is lost:
- If `key.txt.age` exists and you know the password → regenerate `key.txt`
- If `key.txt.age` doesn't exist → data is unrecoverable

**Recommendation:** Store `key.txt.age` and its password in a password manager.
