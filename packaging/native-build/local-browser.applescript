on helperCommand()
    set bundlePath to POSIX path of (path to me)
    return quoted form of (bundlePath & "Contents/Resources/native-host")
end helperCommand

on run
    try
        set helper to my helperCommand()
        set engineAddress to do shell script helper & " engine-origin"
        if engineAddress is "" then
            set engineAddress to text returned of (display dialog "Enter the HTTPS address of your Ponderosa test Engine, including the port if shown. This development helper will pair only to that Engine." default answer "" with title "Ponderosa Local Browser Development")
            do shell script helper & " enroll-origin " & quoted form of engineAddress
        end if
        set deviceKey to do shell script helper & " public-key"
        set choice to button returned of (display dialog "Install the Ponderosa extension in the dedicated Chrome window this helper opens. Follow the setup instructions included with your download. Then use Manage Extension to enable Allow in Incognito. Copy Device Key is for the Engine administrator during first setup." buttons {"Done", "Copy Device Key", "Open Setup Chrome"} default button "Open Setup Chrome" with title "Ponderosa Local Browser")
        if choice is "Copy Device Key" then
            set the clipboard to deviceKey
        else if choice is "Open Setup Chrome" then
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
