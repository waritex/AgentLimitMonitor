Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
currentDir = fso.GetParentFolderName(WScript.ScriptFullName)
WshShell.CurrentDirectory = currentDir

packagedExe = currentDir & "\dist\AgentLimitsMonitor-win32-x64\AgentLimitsMonitor.exe"
electronExe = currentDir & "\node_modules\electron\dist\electron.exe"

If fso.FileExists(packagedExe) Then
    WshShell.Run """" & packagedExe & """", 0, False
ElseIf fso.FileExists(electronExe) Then
    WshShell.Run """" & electronExe & """ .", 0, False
Else
    WshShell.Run "cmd /c npm start", 0, False
End If
