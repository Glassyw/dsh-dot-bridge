param([ValidateSet('protect','unprotect')][string]$Mode)
$ErrorActionPreference='Stop'
try {
 Add-Type -AssemblyName System.Security
 $inputBytes=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
 try {
  if ($Mode -eq 'protect') {
   $result=[Security.Cryptography.ProtectedData]::Protect($inputBytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
  } else {
   $result=[Security.Cryptography.ProtectedData]::Unprotect($inputBytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
  }
  try {[Console]::Out.Write([Convert]::ToBase64String($result))}
  finally {[Array]::Clear($result,0,$result.Length)}
 } finally {[Array]::Clear($inputBytes,0,$inputBytes.Length)}
} catch { [Console]::Error.WriteLine('DPAPI operation failed'); exit 1 }

