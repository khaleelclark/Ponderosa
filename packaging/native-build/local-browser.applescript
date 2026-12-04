on helperCommand()
    set bundlePath to POSIX path of (path to me)
    return quoted form of (bundlePath & "Contents/Resources/native-host")
end helperCommand

on run
    try
        set helper to my helperCommand()
        set deviceKey to do shell script helper & " public-key"
        set choice to button returned of (display dialog "Install the Ponderosa extension in the Chrome window this helper opens. Then use Manage Extension to enable Allow in Incognito. Copy Device Key is for the Engine administrator during first setup." buttons {"Done", "Copy Device Key", "Open Extension Store"} default button "Open Extension Store" with title "Ponderosa Local Browser")
        if choice is "Copy Device Key" then
            set the clipboard to deviceKey
        else if choice is "Open Extension Store" then
            do shell script helper & " setup"
        end if
    on error problem number code
        if code is not -128 then display alert "Local browser setup failed" message problem
    end try
end run

on open location launchURL
    try
        do shell script (my helperCommand()) & " launch " & quoted form of launchURL
    on error problem
        display alert "Could not open the local browser" message problem
    end try
end open location
