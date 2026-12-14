# Salesforce by Loyally

Salesforce is a leading cloud-based CRM platform that helps businesses of all sizes unify customer data, manage sales pipelines, and deliver connected customer experiences across sales, service, and marketing.

RingCentral supports Salesforce via a trusted third-party vendor and Premium Partner [Loyally](https://loyally.eu/).

!!! money "As a third-party integration, the Salesforce integration comes at an additional cost"

<iframe width="560" height="315" src="https://www.youtube.com/embed/QaaYMJCNOZc?si=2hcCqTxIs2s1ZYls" title="YouTube video player" frameborder="0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe>

## Setup and configuration

### Sign up for Salesforce

The Salesforce integration is a paid, third-party integration provided by Loyally. Sign up to get started.

[Purchase the Connector](https://buy.stripe.com/5kQcN5bpb8I150V3dXdUY1l)

### Install the extension

If you have not already done so, begin by [installing App Connect](https://chromewebstore.google.com/detail/ringcentral-app-connect/kkhkjhafgdlihndcbnebljipgkandkhh?hl=en) from the Chrome web store. 

### Connect to Salesforce

Complete guide found here: [Salesforce Setup Guide](https://loyally.eu/rcappconnect-salesforce-guide/index.html)

Once the App Connect extension has been installed, follow these steps to setup and configure the extension for Salesforce. 

1. Login to your Salesforce account.

2. If you want to set up a dedicated API user for communication with Salesforce, follow step 2 of the guide shared above.

3. Set up an External Client App (ECA). You can follow step 3 of the guide shared above or follow the instruction video below .

    <iframe width="560" height="315" src="https://www.youtube.com/embed/hey6Pn79SjE?si=Amcv01jqqDubQSQz" title="YouTube video player" frameborder="0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe>

4. While visiting a Salesforce page, click the App Connect quick access button at the side of the browser to bring the application to the foreground. 
   Or open the extension directly via the "puzzel icon" next to your URL address bar.
   
5. Select Salesforce in the list of connectors. You can search for it by typing 'Salesforce' in the searchbar.

    ![Connect to Salesforce](../img/salesforce-platform-selection.png)

    Click the connect button at the right side when you hover over the result.

6. Input your Salesforce domain (admin only).

    ![Connect to Salesforce](../img/salesforce-domain-configuration.png)

7. Input the Oauth credentials and related information as displayed below. 
    <br><i>- Consumer Key and Secret are only visible to an RC admin.</i>
    <br><i>- Use the Consumer Key and Secret from your External Client App. (See step 2)</i>

    ![Connect to Salesforce](../img/salesforce-oauth-configuration.png)

8. Click the "Next" button. 

9. When you login successfully, the extension will automatically update to show you are connected to Salesforce. If you are connected, the button next to Salesforce will say, "logout".

    ![Connect to Salesforce](../img/salesforce-connected.png)

And with that, you will be connected and ready to begin.

Be sure to read the user guide to configure the integration to your needs.
You can find the guide [here](https://appconnect.labs.ringcentral.com/users/access/)